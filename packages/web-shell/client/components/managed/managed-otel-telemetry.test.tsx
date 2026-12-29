/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { buildTimeline } from '../../trajectory/buildTimeline';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import { summarizeTrajectory } from '../../trajectory/summarizeTrajectory';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { createManagedTrajectoryTranscriptClient } from './managed-trajectory';
import { planManagedRequestTimingInsertions } from './managed-trajectory-stats';
import { mergeManagedTimelineIntoPanelSnapshot } from './managed-usage-timeline';
import { managedDiagnosticStatsToPanelSnapshot } from './managed-usage-stats';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedDiagnosticStats,
  ManagedSessionModelTelemetry,
} from './managed-agent-provider';

const MODEL = 'qwen3-coder-plus';
const MODEL_KEY = createHash('sha256').update(MODEL).digest('hex');
function modelKeyFor(model: string): string {
  return createHash('sha256').update(model).digest('hex');
}

function makeBucket(overrides?: {
  total?: number;
  success?: number;
  error?: number;
  prompt?: number;
  candidates?: number;
  cached?: number;
}) {
  const total = overrides?.total ?? 25;
  const success = overrides?.success ?? 24;
  const error = overrides?.error ?? total - success;
  const prompt = overrides?.prompt ?? 40_000;
  const candidates = overrides?.candidates ?? 5_000;
  const cached = overrides?.cached ?? 20_000;
  return {
    requests: { total, success, error, cancelled: 0, interrupted: 0 },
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
    failures: { http: 0, transport: 0, timeout: 0, other: 0 },
    backoffRetries: error,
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
    readRevision: '42',
    availability: 'available',
    coverageReasons: [],
    sourceSequence: '42',
    promptCount: 2,
    statistics: {
      version: 2,
      snapshotRevision: 1,
      observedAt: 1_700_000_050_000,
      coverage: { gaps: [] },
      totals: bucket,
      sources: {
        main: bucket,
        hook: makeBucket(EMPTY_BUCKET_COUNTS),
        compression: makeBucket(EMPTY_BUCKET_COUNTS),
      },
      models: [
        { key: MODEL_KEY, name: MODEL, nameTruncated: false, metrics: bucket },
      ],
      overflow: makeBucket(EMPTY_BUCKET_COUNTS),
      recent: [],
      modelBreakdownOmitted: false,
      samplesTruncated: true,
    },
    ...overrides,
  };
}

const EMPTY_BUCKET_COUNTS = {
  total: 0,
  success: 0,
  prompt: 0,
  candidates: 0,
  cached: 0,
};

function setSnapshotFailures(
  stats: ManagedDiagnosticStats,
  overrides: Partial<{
    http: number;
    transport: number;
    timeout: number;
    other: number;
  }>,
) {
  const failures = {
    http: 0,
    transport: 0,
    timeout: 0,
    other: 0,
    ...overrides,
  };
  stats.statistics!.totals.failures = { ...failures };
  const model = stats.statistics!.models[0];
  if (model) model.metrics.failures = { ...failures };
}

type SnapshotRecentSample = NonNullable<
  NonNullable<ManagedDiagnosticStats['statistics']>['recent']
>[number];

function makeErrorSample(
  executionId: string,
  at: number,
  failureKind = 'timeout',
): SnapshotRecentSample {
  return {
    executionId,
    source: 'main',
    modelKey: MODEL_KEY,
    at,
    outcome: 'error',
    durationMs: 100,
    ttftMs: null,
    generationMs: null,
    outputTokens: null,
    failureKind,
    statusCode: null,
    backoffRetryOrdinal: 0,
  };
}

function makeTelemetry(
  sessionId: string,
  count = 25,
  model = MODEL,
): ManagedSessionModelTelemetry {
  const key = modelKeyFor(model);
  const base = 1_700_000_040_000;
  const attempts = Array.from({ length: count }, (_, i) => ({
    v: 1 as const,
    executionId: `exec-${i + 1}`,
    sessionId,
    promptId: i < 12 ? 'prompt-1' : 'prompt-2',
    source: 'main' as const,
    model,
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
    timingSamplesByModel: { [key]: timingSamples },
    timingSamplesTruncated: false,
    failuresByModel: attempts[2]
      ? {
          [key]: {
            byKind: { '429': 1 },
            recent: [
              {
                executionId: attempts[2].executionId,
                at: attempts[2].at,
                kind: '429',
              },
            ],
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
          slowestMs: 300,
        },
      ],
    },
  };
}

describe('managed local OTel per-request telemetry integration', () => {
  afterEach(() => vi.unstubAllGlobals());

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
    const requestInit = fetchMock.mock.calls.at(-1)?.[1] as
      | { headers?: HeadersInit; credentials?: RequestCredentials }
      | undefined;
    expect(requestInit?.credentials).toBeUndefined();
    const headers = new Headers(requestInit?.headers);
    expect(headers.get('authorization')).toBe('Bearer secret-token');
    expect(headers.get('accept')).toBe('application/json');

    const includeProvider = createJavaManagedAgentProvider({
      baseUrl: 'http://127.0.0.1:41999',
      enableLocalTelemetry: true,
      credentials: 'include',
      fetch: fetchMock as unknown as typeof fetch,
    });
    await includeProvider.diagnostics!.getModelTelemetry!('sess-1', {
      clientId: 'c1',
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:41999/managed/local/telemetry/sessions/sess-1',
      expect.objectContaining({ credentials: 'include' }),
    );

    const foreign = await localProvider.diagnostics!.getModelTelemetry!(
      'sess-other',
      { clientId: 'c1' },
    );
    expect(foreign).toBeUndefined();

    vi.stubGlobal('fetch', function (this: unknown) {
      if (this !== globalThis) throw new TypeError('Illegal invocation');
      return fetchMock();
    });
    const defaultProvider = createJavaManagedAgentProvider({
      baseUrl: 'http://127.0.0.1:41999',
      enableLocalTelemetry: true,
    });
    const defaultResult = await defaultProvider.diagnostics!.getModelTelemetry!(
      'sess-1',
      { clientId: 'c1' },
    );
    expect(defaultResult?.recordCount).toBe(2);
  });

  it('rejects malformed nested telemetry shapes without throwing the panel path', async () => {
    const base = makeTelemetry('sess-1', 1);
    const va = base.attempts[0]!;
    const badMin = { ...base.usageHistory.minutes[0]!, startMs: 1e20 };
    const badTurn = { ...base.usageHistory.turns[0]!, startMs: -1 };
    const badSample = { at: 1e20, ttftMs: 1, generationMs: 1, outputTokens: 1 };
    const badRecent = { byKind: {}, recent: [{ at: 1e20, kind: 'x' }] };
    const badRecentNull = { byKind: { '429': 1 }, recent: [null] };
    for (const malformed of [
      { ...base, attempts: [null] },
      { ...base, attempts: [{ ...va, at: 1e20 }] },
      { ...base, attempts: [{ ...va, startedAt: -1 }] },
      { ...base, timingSamplesByModel: { [MODEL_KEY]: [badSample] } },
      { ...base, failuresByModel: { [MODEL_KEY]: badRecent } },
      { ...base, usageHistory: { ...base.usageHistory, minutes: [badMin] } },
      { ...base, usageHistory: { ...base.usageHistory, turns: [badTurn] } },
      { ...base, attempts: [{ ...va, promptId: 123 }] },
      { ...base, attempts: [{ ...va, subagentName: 42 }] },
      { ...base, attempts: [{ ...va, modelKey: 7 }] },
      { ...base, attempts: [{ ...va, errorType: 1 }] },
      { ...base, attempts: [{ ...va, failureReason: 1 }] },
      { ...base, attempts: [{ ...va, candidatesTokens: '30' }] },
      { ...base, attempts: [{ ...va, timingExcluded: 'true' }] },
      { ...base, attempts: [{ ...va, v: 2 }] },
      { ...base, timingSamplesTruncated: 'false' },
      { ...base, usageHistory: {} },
      { ...base, usageHistory: { ...base.usageHistory, minutes: {} } },
      { ...base, usageHistory: { ...base.usageHistory, minutes: [null] } },
      {
        ...base,
        usageHistory: {
          ...base.usageHistory,
          minutes: [{ startMs: 1, requests: 1, errors: 0 }],
        },
      },
      { ...base, usageHistory: { ...base.usageHistory, turns: {} } },
      { ...base, usageHistory: { ...base.usageHistory, turns: [null] } },
      { ...base, timingSamplesByModel: { [MODEL_KEY]: {} } },
      { ...base, timingSamplesByModel: { [MODEL_KEY]: [null] } },
      { ...base, failuresByModel: { [MODEL_KEY]: { byKind: {}, recent: {} } } },
      { ...base, failuresByModel: { [MODEL_KEY]: { byKind: [], recent: [] } } },
      { ...base, failuresByModel: { [MODEL_KEY]: badRecentNull } },
    ]) {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'http://127.0.0.1:41999',
        enableLocalTelemetry: true,
        fetch: vi.fn(async () => ({
          ok: true,
          json: async () => malformed,
        })) as unknown as typeof fetch,
      });
      expect(
        await provider.diagnostics!.getModelTelemetry!('sess-1', {
          clientId: 'c1',
        }),
      ).toBeUndefined();
    }
  });

  it('enriches Managed Usage & Time panel snapshot with 200-window timing, failures, and usageHistory for single sessions (including zero-child rollup)', () => {
    const telemetry = makeTelemetry('sess-1', 25);
    const baseStats = makeStats('sess-1', {
      rollup: {
        scope: 'subtree',
        availability: 'available',
        coverageReasons: [],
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
      { includeChildren: true, modelTelemetry: telemetry },
    );

    expect(snapshot.models[MODEL_KEY]?.timingSamples).toHaveLength(24);
    expect(snapshot.models[MODEL_KEY]?.failures).toEqual({
      byKind: { '429': 1 },
      recent: [
        {
          executionId: telemetry.attempts[2]!.executionId,
          at: telemetry.attempts[2]!.at,
          kind: '429',
        },
      ],
    });
    expect(snapshot.timingSamplesTruncated).toBeUndefined();
    expect(snapshot.usageHistory?.minutes).toHaveLength(1);
    expect(snapshot.usageHistory?.turns).toHaveLength(1);

    // Multi-child subtree must NOT mix self-only local OTel telemetry
    const subtreeStats = makeStats('sess-1', {
      rollup: {
        scope: 'subtree',
        availability: 'available',
        coverageReasons: [],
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
      { includeChildren: true, modelTelemetry: telemetry },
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
      { isLatestPage: true, hasMore: false, modelTelemetry: telemetry },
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
      modelKey: MODEL_KEY,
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
    expect(panel.models[MODEL_KEY]?.timingSamples).toHaveLength(5);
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
      { isLatestPage: true, hasMore: false, modelTelemetry: partialTelemetry },
    );
    expect(insertions).toHaveLength(7);
  });

  it('keeps cumulative failure counts while adopting better OTel recent failure samples', () => {
    const base = 1_700_000_040_000;
    const stats = makeStats('sess-fail');
    setSnapshotFailures(stats, { http: 61 });
    const recent = Array.from({ length: 50 }, (_, i) => ({
      at: base + i * 1_000,
      kind: '429',
    }));
    const telemetry = {
      ...makeTelemetry('sess-fail', 1),
      recordCount: 1_000,
      failuresByModel: {
        [MODEL_KEY]: { byKind: { '429': 60 }, recent },
      },
      timingSamplesByModel: {},
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: telemetry,
    });
    expect(snapshot.models[MODEL_KEY]?.failures?.byKind).toEqual({ http: 61 });
    expect(snapshot.models[MODEL_KEY]?.failures?.recent).toHaveLength(50);

    const totalsStats = makeStats('sess-fail');
    setSnapshotFailures(totalsStats, { http: 61 });
    totalsStats.statistics = { ...totalsStats.statistics!, models: [] };
    const totalsSnapshot = managedDiagnosticStatsToPanelSnapshot(
      totalsStats,
      undefined,
      { modelTelemetry: telemetry },
    );
    expect(totalsSnapshot.models.totals?.failures?.byKind).toEqual({
      http: 61,
    });
    expect(totalsSnapshot.models.totals?.failures?.recent).toHaveLength(50);
  });

  it('dedupes snapshot and OTel recent failures by executionId while keeping distinct executions', () => {
    const base = 1_700_000_040_000;
    const stats = makeStats('sess-dedup');
    setSnapshotFailures(stats, { timeout: 1 });
    stats.statistics!.recent = [makeErrorSample('exec-same', base + 1_000)];
    const telemetry = {
      ...makeTelemetry('sess-dedup', 1),
      recordCount: 1,
      timingSamplesByModel: {},
      failuresByModel: {
        [MODEL_KEY]: {
          byKind: { TimeoutError: 1 },
          recent: [
            {
              executionId: 'exec-same',
              at: base + 1_001,
              kind: 'TimeoutError',
            },
          ],
        },
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: telemetry,
    });
    expect(snapshot.models[MODEL_KEY]?.failures?.recent).toEqual([
      { executionId: 'exec-same', at: base + 1_001, kind: 'TimeoutError' },
    ]);

    const distinctSnapshot = managedDiagnosticStatsToPanelSnapshot(
      makeStats('sess-dedup-2'),
      undefined,
      {
        modelTelemetry: {
          ...makeTelemetry('sess-dedup-2', 1),
          recordCount: 2,
          timingSamplesByModel: {},
          failuresByModel: {
            [MODEL_KEY]: {
              byKind: { '429': 2 },
              recent: [
                { executionId: 'exec-a', at: base + 5_000, kind: '429' },
                { executionId: 'exec-b', at: base + 5_000, kind: '429' },
              ],
            },
          },
        },
      },
    );
    expect(
      distinctSnapshot.models[MODEL_KEY]?.failures?.recent.map(
        (item) => item.executionId,
      ),
    ).toEqual(['exec-a', 'exec-b']);
  });

  it('unions failure kinds for disjoint snapshot and OTel execution samples', () => {
    const base = 1_700_000_040_000;
    const stats = makeStats('sess-union');
    setSnapshotFailures(stats, { timeout: 3 });
    stats.statistics!.recent = Array.from({ length: 3 }, (_, i) =>
      makeErrorSample(`legacy-${i + 1}`, base + 1_000 + i * 1_000),
    );
    const telemetry = {
      ...makeTelemetry('sess-union', 1),
      recordCount: 10,
      timingSamplesByModel: {},
      failuresByModel: {
        [MODEL_KEY]: {
          byKind: { '429': 5 },
          recent: Array.from({ length: 5 }, (_, i) => ({
            executionId: `otel-${i + 1}`,
            at: base + 10_000 + i * 1_000,
            kind: '429',
          })),
        },
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: telemetry,
    });
    expect(snapshot.models[MODEL_KEY]?.failures?.byKind).toEqual({
      timeout: 3,
      '429': 5,
    });
    expect(snapshot.models[MODEL_KEY]?.failures?.truncated).toBeUndefined();
    expect(snapshot.models[MODEL_KEY]?.failures?.recent).toHaveLength(8);

    stats.statistics = { ...stats.statistics!, models: [] };
    const totalsSnapshot = managedDiagnosticStatsToPanelSnapshot(
      stats,
      undefined,
      { modelTelemetry: telemetry },
    );
    expect(totalsSnapshot.models.totals?.failures?.byKind).toEqual({
      timeout: 3,
      '429': 5,
    });
    expect(totalsSnapshot.models.totals?.failures?.recent).toHaveLength(8);
  });

  it('derives trend window size from the selected OTel source and marks incomplete history separately', () => {
    const base = 1_700_000_040_000;
    const largeBucket = makeBucket({
      total: 250,
      success: 250,
      error: 0,
      prompt: 100_000,
      candidates: 20_000,
      cached: 50_000,
    });
    const stats = makeStats('sess-window');
    stats.statistics!.totals = largeBucket;
    stats.statistics!.models[0]!.metrics = largeBucket;
    const samples = Array.from({ length: 200 }, (_, i) => ({
      at: base + i * 1_000,
      ttftMs: 100,
      generationMs: 200,
      outputTokens: 50,
    }));
    const telemetry = {
      ...makeTelemetry('sess-window', 1),
      recordCount: 225,
      timingSamplesByModel: { [MODEL_KEY]: samples },
      timingSamplesTruncated: true,
      failuresByModel: {},
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: telemetry,
    });
    expect(snapshot.models[MODEL_KEY]?.timingSamples).toHaveLength(200);
    expect(snapshot.timingSamplesTruncated).toBe(true);
    expect(snapshot.timingWindowSize).toBe(200);

    const partialSnapshot = managedDiagnosticStatsToPanelSnapshot(
      stats,
      undefined,
      {
        modelTelemetry: {
          ...telemetry,
          recordCount: 150,
          timingSamplesByModel: { [MODEL_KEY]: samples.slice(0, 150) },
          timingSamplesTruncated: false,
        },
      },
    );
    expect(partialSnapshot.models[MODEL_KEY]?.timingSamples).toHaveLength(150);
    expect(partialSnapshot.timingSamplesTruncated).toBe(true);
    expect(partialSnapshot.timingWindowSize).toBe(150);
  });

  it('recomputes trend window from adopted sample rows and flags merged totals truncation', () => {
    const base = 1_700_000_040_000;
    const modelA = 'model-a';
    const modelB = 'model-b';
    const keyA = modelKeyFor(modelA);
    const keyB = modelKeyFor(modelB);
    const makeSamples = (offset: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        at: base + offset + i * 1_000,
        ttftMs: 100,
        generationMs: 200,
        outputTokens: 50,
      }));
    const stats = makeStats('sess-multi');
    stats.statistics!.totals = makeBucket({
      total: 250,
      success: 250,
      error: 0,
      prompt: 100_000,
      candidates: 20_000,
      cached: 50_000,
    });
    const modelBucket = makeBucket({
      total: 125,
      success: 125,
      error: 0,
      prompt: 50_000,
      candidates: 10_000,
      cached: 25_000,
    });
    stats.statistics!.models = [
      { key: keyA, name: modelA, nameTruncated: false, metrics: modelBucket },
      { key: keyB, name: modelB, nameTruncated: false, metrics: modelBucket },
    ];
    const multiSnapshot = managedDiagnosticStatsToPanelSnapshot(
      stats,
      undefined,
      {
        modelTelemetry: {
          ...makeTelemetry('sess-multi', 1),
          recordCount: 150,
          timingSamplesByModel: {
            [keyA]: makeSamples(0, 75),
            [keyB]: makeSamples(500, 75),
          },
          timingSamplesTruncated: false,
          failuresByModel: {},
        },
      },
    );
    expect(multiSnapshot.models[keyA]?.timingSamples).toHaveLength(75);
    expect(multiSnapshot.models[keyB]?.timingSamples).toHaveLength(75);
    expect(multiSnapshot.timingSamplesTruncated).toBe(true);
    expect(multiSnapshot.timingWindowSize).toBe(150);

    const totalsOnlyStats = makeStats('sess-totals-only');
    totalsOnlyStats.statistics!.totals = makeBucket({
      total: 250,
      success: 250,
      error: 0,
      prompt: 100_000,
      candidates: 20_000,
      cached: 50_000,
    });
    totalsOnlyStats.statistics!.models = [];
    const totalsOnlySnapshot = managedDiagnosticStatsToPanelSnapshot(
      totalsOnlyStats,
      undefined,
      {
        modelTelemetry: {
          ...makeTelemetry('sess-totals-only', 1),
          recordCount: 250,
          timingSamplesByModel: {
            [keyA]: makeSamples(0, 125),
            [keyB]: makeSamples(500, 125),
          },
          timingSamplesTruncated: false,
          failuresByModel: {},
        },
      },
    );
    expect(totalsOnlySnapshot.models.totals?.timingSamples).toHaveLength(200);
    expect(totalsOnlySnapshot.timingSamplesTruncated).toBe(true);
    expect(totalsOnlySnapshot.timingWindowSize).toBe(200);
  });

  it('matches long model names via the stable model key even when the snapshot label is truncated', () => {
    const longModel = 'm'.repeat(130);
    const key = modelKeyFor(longModel);
    const stats = makeStats('sess-long');
    const bucket = makeBucket({
      total: 25,
      success: 25,
      error: 0,
      prompt: 40_000,
      candidates: 5_000,
      cached: 20_000,
    });
    stats.statistics!.totals = bucket;
    stats.statistics!.models = [
      { key, name: 'm'.repeat(128), nameTruncated: true, metrics: bucket },
    ];
    const telemetry = makeTelemetry('sess-long', 25, longModel);
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: telemetry,
    });
    expect(snapshot.models[key]?.label).toBe(`${'m'.repeat(128)}…`);
    expect(snapshot.models[key]?.timingSamples).toHaveLength(24);
  });

  it('forwards valid firstVisibleOffsetMs into Trajectory timing frames and timeline marks', () => {
    const base = 1_700_000_040_000;
    const telemetry = {
      ...makeTelemetry('sess-fvo', 1),
      attempts: [
        {
          v: 1 as const,
          executionId: 'exec-fvo',
          sessionId: 'sess-fvo',
          promptId: 'prompt-fvo',
          source: 'main' as const,
          model: MODEL,
          startedAt: base + 1_000,
          at: base + 2_000,
          durationMs: 1_000,
          ttftMs: 100,
          firstVisibleOffsetMs: 650,
          outcome: 'success' as const,
          attempt: 1,
          inputTokens: 100,
          outputTokens: 20,
        },
      ],
      timingSamplesByModel: {},
    };
    const insertions = planManagedRequestTimingInsertions(
      'sess-fvo',
      makeStats('sess-fvo'),
      [
        {
          sequence: 1,
          eventId: 'e1',
          type: 'accepted',
          turnId: 'turn_1',
          at: base + 500,
          text: 'hi',
        },
      ],
      new Map([[0, 0]]),
      { isLatestPage: true, hasMore: false, modelTelemetry: telemetry },
    );
    expect(insertions).toHaveLength(1);
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(insertions.flatMap((ins) => [...ins.frames])),
    );
    const row = trajectory.rows.find((entry) => entry.kind === 'request');
    expect(row?.timing?.firstVisibleOffsetMs).toBe(650);
    const timeline = buildTimeline(trajectory, { mode: 'active' });
    const span = timeline.spans.find((entry) => entry.row.kind === 'request');
    expect(span?.ttftEnd).toBe(span!.start + 650);
  });

  it('fills UsageHistory tool counts from complete timeline spans and keeps them unknown when coverage is incomplete', () => {
    const base = 1_700_000_040_000;
    const telemetry = makeTelemetry('sess-tools', 25);
    const panel = managedDiagnosticStatsToPanelSnapshot(
      makeStats('sess-tools'),
      undefined,
      { modelTelemetry: telemetry },
    );
    expect(panel.usageHistory?.turns[0]?.tools).toBeUndefined();

    const makeTimeline = (
      turnId: string,
      overrides: Partial<{
        availability: 'available' | 'partial' | 'not_recorded';
        truncated: boolean;
        coverageReasons: string[];
      }> = {},
    ) => ({
      schemaVersion: 1 as const,
      sessionId: 'sess-tools',
      availability: 'available' as const,
      coverageReasons: [] as string[],
      truncated: false,
      turns: [
        {
          turnId,
          status: 'completed',
          createdAt: base,
          completedAt: base + 30_000,
          wallMs: 30_000,
          setupWaitMs: null,
          approvalWaitMs: null,
          workMs: 30_000,
        },
      ],
      spans: [
        {
          id: 'tool:call-1',
          kind: 'tool' as const,
          category: 'tool_call',
          label: 'read_file',
          turnId,
          startMs: base + 2_000,
          endMs: base + 2_500,
        },
      ],
      ...overrides,
    });

    const directMatch = mergeManagedTimelineIntoPanelSnapshot(
      panel,
      makeTimeline('prompt-1'),
    );
    expect(directMatch.usageHistory?.turns[0]?.tools).toBe(1);

    const zeroToolSpans = mergeManagedTimelineIntoPanelSnapshot(panel, {
      ...makeTimeline('prompt-1'),
      spans: [],
    });
    expect(zeroToolSpans.usageHistory?.turns[0]?.tools).toBe(0);
    expect(zeroToolSpans.executionSpansTruncated).toBeUndefined();

    const partialZeroToolSpans = mergeManagedTimelineIntoPanelSnapshot(panel, {
      ...makeTimeline('prompt-1', { availability: 'partial', truncated: true }),
      spans: [],
    });
    expect(partialZeroToolSpans.usageHistory?.turns[0]?.tools).toBeUndefined();

    const notRecorded = {
      ...makeTimeline('prompt-1', { availability: 'not_recorded' }),
      spans: [],
    };
    const zeroDur = makeTimeline('prompt-1');
    zeroDur.spans[0]!.endMs = zeroDur.spans[0]!.startMs;
    for (const tl of [notRecorded, zeroDur]) {
      const result = mergeManagedTimelineIntoPanelSnapshot(panel, tl);
      expect(result.usageHistory?.turns[0]?.tools).toBeUndefined();
    }

    const publicId = 'turn_public_1';
    const windowMatched = mergeManagedTimelineIntoPanelSnapshot(
      panel,
      makeTimeline(publicId),
    );
    expect(windowMatched.usageHistory?.turns[0]?.tools).toBe(1);

    const incomplete = mergeManagedTimelineIntoPanelSnapshot(
      panel,
      makeTimeline(publicId, { availability: 'partial', truncated: true }),
    );
    expect(incomplete.usageHistory?.turns[0]?.tools).toBeUndefined();
  });

  it('does not double-count overlapping failures when the winning snapshot recent window is truncated', () => {
    const base = 1_700_000_040_000;
    const stats = makeStats('sess-long-fail');
    setSnapshotFailures(stats, { timeout: 60 });
    stats.statistics!.recent = Array.from({ length: 20 }, (_, i) =>
      makeErrorSample(`exec-${41 + i}`, base + (41 + i) * 1_000),
    );
    const telemetry = {
      ...makeTelemetry('sess-long-fail', 1),
      recordCount: 50,
      timingSamplesByModel: {},
      failuresByModel: {
        [MODEL_KEY]: {
          byKind: { timeout: 50 },
          recent: Array.from({ length: 50 }, (_, i) => ({
            executionId: `exec-${11 + i}`,
            at: base + (11 + i) * 1_000,
            kind: 'timeout',
          })),
        },
      },
    };
    const sameKind = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: telemetry,
    });
    expect(sameKind.models[MODEL_KEY]?.failures?.byKind).toEqual({
      timeout: 60,
    });
    expect(sameKind.models[MODEL_KEY]?.failures?.recent).toHaveLength(50);

    setSnapshotFailures(stats, { http: 60 });
    const crossBucket = managedDiagnosticStatsToPanelSnapshot(
      stats,
      undefined,
      {
        modelTelemetry: {
          ...telemetry,
          failuresByModel: {
            [MODEL_KEY]: {
              byKind: { '429': 50 },
              recent: Array.from({ length: 50 }, (_, i) => ({
                executionId: `exec-${11 + i}`,
                at: base + (11 + i) * 1_000,
                kind: '429',
              })),
            },
          },
        },
      },
    );
    expect(crossBucket.models[MODEL_KEY]?.failures?.byKind).toEqual({
      http: 60,
    });
    expect(crossBucket.models[MODEL_KEY]?.failures?.truncated).toBe(true);

    setSnapshotFailures(stats, { timeout: 30 });
    const fail2 = {
      byKind: { '503': 2 },
      recent: [101, 102].map((n) => ({
        executionId: `exec-${n}`,
        at: base + n,
        kind: '503',
      })),
    };
    const partial = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: { ...telemetry, failuresByModel: { [MODEL_KEY]: fail2 } },
    });
    expect(partial.models[MODEL_KEY]?.failures).toMatchObject({
      byKind: { timeout: 30 },
      truncated: true,
    });
    expect(partial.models[MODEL_KEY]?.failures?.recent).toHaveLength(22);

    const protoByKind = JSON.parse('{"constructor": 2, "__proto__": 1}');
    const protoStats = makeStats('sess-proto');
    protoStats.statistics = { ...protoStats.statistics!, models: [] };
    const protoModel = { byKind: protoByKind, recent: [] };
    const protoSnap = managedDiagnosticStatsToPanelSnapshot(
      protoStats,
      undefined,
      {
        modelTelemetry: {
          ...makeTelemetry('sess-proto', 1),
          failuresByModel: { [MODEL_KEY]: protoModel },
          timingSamplesByModel: {},
        },
      },
    );
    expect(protoSnap.models.totals?.failures?.byKind?.['constructor']).toBe(2);
    expect(protoSnap.models.totals?.failures?.byKind?.['__proto__']).toBe(1);
  });

  it('accepts interrupted attempts in route telemetry payloads', async () => {
    const base = makeTelemetry('sess-1', 1);
    const payload = {
      ...base,
      attempts: [{ ...base.attempts[0]!, outcome: 'interrupted' }],
    };
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://127.0.0.1:41999',
      enableLocalTelemetry: true,
      fetch: vi.fn(async () => ({
        ok: true,
        json: async () => payload,
      })) as unknown as typeof fetch,
    });
    const parsed = await provider.diagnostics!.getModelTelemetry!('sess-1', {
      clientId: 'c1',
    });
    expect(parsed?.attempts[0]?.outcome).toBe('interrupted');
  });

  it('ignores malformed usageHistory arrays in panel enrichment without throwing', () => {
    const base = makeStats('sess-defensive');
    const telemetry = makeTelemetry('sess-defensive', 1);
    const bad = {
      ...telemetry,
      usageHistory: { ...telemetry.usageHistory, turns: {} },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(base, undefined, {
      modelTelemetry: bad as never,
    });
    expect(snapshot.usageHistory).toBeUndefined();
  });

  it('omits unnormalized reasoningTokens from trajectory usage frames', () => {
    const base = 1_700_000_040_000;
    const stats = makeStats('sess-reason');
    stats.statistics!.recent = [];
    const telemetry = {
      ...makeTelemetry('sess-reason', 1),
      attempts: [
        {
          ...makeTelemetry('sess-reason', 1).attempts[0]!,
          executionId: 'exec-reason',
          startedAt: base + 100,
          at: base + 200,
          durationMs: 100,
          ttftMs: 10,
          inputTokens: 100,
          outputTokens: 50,
          candidatesTokens: 30,
          thoughtsTokens: 30,
          cachedTokens: 20,
        },
      ],
    };
    const insertions = planManagedRequestTimingInsertions(
      'sess-reason',
      stats,
      [
        {
          sequence: 1,
          eventId: 'e1',
          type: 'accepted',
          turnId: 'turn_1',
          at: base + 50,
          text: 'hi',
        },
      ],
      new Map([[0, 0]]),
      { isLatestPage: true, hasMore: false, modelTelemetry: telemetry },
    );
    expect(insertions).toHaveLength(1);
    const usageFrame = insertions[0]!.frames.find(
      (frame) =>
        (frame.data as { update?: { _meta?: { usage?: unknown } } }).update
          ?._meta?.usage !== undefined,
    );
    expect(
      (
        usageFrame?.data as {
          update?: { _meta?: { usage?: unknown } };
        }
      ).update?._meta?.usage,
    ).toEqual({ inputTokens: 100, outputTokens: 30, cachedReadTokens: 20 });
  });

  it('excludes internal side-query and forked_query attempts from Trajectory P4 insertions', () => {
    const base = 1_700_000_040_000;
    const stats = makeStats('sess-internal-traj');
    stats.statistics!.recent = [
      {
        executionId: 'exec-main-1',
        source: 'main',
        modelKey: MODEL_KEY,
        at: base + 2_000,
        outcome: 'success',
        durationMs: 1_000,
        ttftMs: 100,
        generationMs: 900,
        outputTokens: 50,
        failureKind: null,
        statusCode: null,
        backoffRetryOrdinal: 0,
      },
      {
        executionId: 'exec-side-1',
        source: 'main',
        modelKey: MODEL_KEY,
        at: base + 3_000,
        outcome: 'success',
        durationMs: 200,
        ttftMs: 50,
        generationMs: 150,
        outputTokens: 10,
        failureKind: null,
        statusCode: null,
        backoffRetryOrdinal: 0,
      },
    ];
    const telemetry = {
      ...makeTelemetry('sess-internal-traj', 1),
      attempts: [
        {
          v: 1 as const,
          executionId: 'exec-main-1',
          sessionId: 'sess-internal-traj',
          promptId: 'prompt-1',
          source: 'main' as const,
          model: MODEL,
          startedAt: base + 1_000,
          at: base + 2_000,
          durationMs: 1_000,
          ttftMs: 100,
          outcome: 'success' as const,
          attempt: 1,
          inputTokens: 1000,
          outputTokens: 50,
        },
        {
          v: 1 as const,
          executionId: 'exec-side-1',
          sessionId: 'sess-internal-traj',
          promptId: 'side-query:permission_classifier_stage1',
          source: 'main' as const,
          model: MODEL,
          startedAt: base + 2_800,
          at: base + 3_000,
          durationMs: 200,
          ttftMs: 50,
          outcome: 'success' as const,
          attempt: 1,
          inputTokens: 2500,
          outputTokens: 10,
        },
        {
          v: 1 as const,
          executionId: 'exec-fork-1',
          sessionId: 'sess-internal-traj',
          promptId: 'forked_query',
          source: 'main' as const,
          model: MODEL,
          startedAt: base + 3_100,
          at: base + 3_300,
          durationMs: 200,
          ttftMs: 50,
          outcome: 'success' as const,
          attempt: 1,
          inputTokens: 1800,
          outputTokens: 15,
        },
      ],
    };
    const main = telemetry.attempts[0]!;
    const timing = {
      at: main.at,
      ttftMs: main.ttftMs,
      generationMs: 900,
      outputTokens: main.outputTokens,
    };
    const filtered = {
      ...telemetry,
      recordCount: telemetry.attempts.length,
      timingSamplesByModel: { [MODEL_KEY]: [timing] },
    };
    const panel = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: filtered,
    });
    expect(panel.models[MODEL_KEY]?.timingSamples).toEqual([timing]);
    const auxOnly = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: {
        ...filtered,
        attempts: [
          { ...main, timingExcluded: true },
          ...telemetry.attempts.slice(1),
        ],
        timingSamplesByModel: {},
      },
    });
    expect(auxOnly.models[MODEL_KEY]?.timingSamples).toBeUndefined();
    expect(
      managedDiagnosticStatsToPanelSnapshot(stats).models[MODEL_KEY]
        ?.timingSamples,
    ).toHaveLength(2);

    const insertions = planManagedRequestTimingInsertions(
      'sess-internal-traj',
      stats,
      [
        {
          sequence: 1,
          eventId: 'e1',
          type: 'accepted',
          turnId: 'turn_1',
          at: base + 500,
          text: 'hi',
        },
      ],
      new Map([[0, 0]]),
      { isLatestPage: true, hasMore: false, modelTelemetry: telemetry },
    );
    expect(insertions).toHaveLength(1);
    const meta = (
      insertions[0]!.frames[0]!.data as {
        update?: { _meta?: { timing?: { executionId?: string } } };
      }
    ).update?._meta;
    expect(meta?.timing?.executionId).toBe('exec-main-1');
  });
});
