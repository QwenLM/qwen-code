import { describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedDiagnosticModelAttempt,
  ManagedDiagnosticStats,
} from './managed-agent-provider';
import { createManagedTrajectoryTranscriptClient } from './managed-trajectory';
import {
  managedStatsSummarySupplement,
  readManagedTrajectoryAttempts,
} from './managed-trajectory-stats';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';

const SESSION_ID = 'sess-attempts-edge';
const MODEL_KEY = 'a'.repeat(64);
const REQUEST = { clientId: 'client-1' };

function makeAttempt(
  overrides: Partial<ManagedDiagnosticModelAttempt> = {},
): ManagedDiagnosticModelAttempt {
  return {
    executionId: '00000000-0000-4000-8000-000000000001',
    source: 'main',
    modelKey: MODEL_KEY,
    startedAt: 1_100,
    at: 2_100,
    outcome: 'success',
    durationMs: 1_000,
    ttftMs: 200,
    generationMs: 800,
    firstVisibleOffsetMs: 250,
    model: 'qwen-test',
    turnId: 'turn-1',
    attemptId: 'att-1',
    inputTokens: 500,
    outputTokens: 120,
    cachedTokens: 200,
    thoughtsTokens: 10,
    totalTokens: 620,
    failureKind: null,
    statusCode: null,
    backoffRetryOrdinal: 0,
    ...overrides,
  };
}

function makePage(
  items: ManagedDiagnosticModelAttempt[],
  overrides: Partial<{
    availability: 'available' | 'partial' | 'not_recorded' | 'unsupported';
    hasMore: boolean;
    nextCursor: string | null;
    sessionId: string;
  }> = {},
) {
  return {
    schemaVersion: 1 as const,
    sessionId: overrides.sessionId ?? SESSION_ID,
    scope: 'self' as const,
    readRevision: '10',
    coveredThroughSequence: '10',
    availability: overrides.availability ?? ('available' as const),
    coverageReasons: [],
    items,
    hasMore: overrides.hasMore ?? false,
    nextCursor: overrides.nextCursor ?? null,
  };
}

describe('managed-trajectory-stats edge coverage (R1-12..R1-14)', () => {
  it('emits usageMissing on single-sided v2 usage and omits out-of-range firstVisibleOffsetMs', async () => {
    const inputOnly = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000011',
      startedAt: 1_100,
      at: 1_600,
      durationMs: 500,
      firstVisibleOffsetMs: 900, // > durationMs: must be omitted
      inputTokens: 400,
      outputTokens: null,
      cachedTokens: null,
      totalTokens: 400,
    });
    const outputOnly = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000012',
      startedAt: 1_700,
      at: 2_200,
      durationMs: 500,
      firstVisibleOffsetMs: 120, // in range: must be kept
      inputTokens: null,
      outputTokens: 80,
      cachedTokens: null,
      totalTokens: 80,
    });
    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn().mockResolvedValue({
        events: [
          {
            id: 1,
            sessionId: SESSION_ID,
            turnId: 'turn-1',
            type: 'accepted',
            at: 1_000,
            data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Hi' }] },
          },
          {
            id: 2,
            sessionId: SESSION_ID,
            turnId: 'turn-1',
            type: 'assistant_delta',
            at: 2_300,
            data: { itemId: 'a-1', text: 'Done' },
          },
        ],
        lastEventId: 2,
        olderCursor: null,
      }),
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(undefined),
        listModelAttempts: vi
          .fn()
          .mockResolvedValue(makePage([inputOnly, outputOnly])),
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const metas = page.events
      .map(
        (ev) =>
          (ev.data as { update?: { _meta?: Record<string, unknown> } }).update
            ?._meta,
      )
      .filter((m): m is Record<string, unknown> => Boolean(m));
    const timingMetas = metas.filter((m) => m.timing);
    const usageMetas = metas.filter((m) => m.usage);

    expect(timingMetas).toHaveLength(2);
    expect(timingMetas[0]!.timing).not.toHaveProperty('firstVisibleOffsetMs');
    expect(timingMetas[1]!.timing).toMatchObject({ firstVisibleOffsetMs: 120 });

    expect(usageMetas).toEqual([
      { usage: { inputTokens: 400 }, usageMissing: ['output'] },
      { usage: { outputTokens: 80 }, usageMissing: ['input'] },
    ]);
  });

  it('anchors attempts to their matching turnId even when timestamps fall in a later turn window and carries promptId', async () => {
    // Attempt belongs to turn-1, but its timestamp lies inside turn-2's window.
    const lateTurn1 = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000021',
      turnId: 'turn-1',
      startedAt: 5_200,
      at: 5_800,
      durationMs: 600,
    });
    const turn2Attempt = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000022',
      turnId: 'turn-2',
      startedAt: 5_300,
      at: 5_900,
      durationMs: 600,
    });
    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn().mockResolvedValue({
        events: [
          {
            id: 1,
            sessionId: SESSION_ID,
            turnId: 'turn-1',
            type: 'accepted',
            at: 1_000,
            data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'First' }] },
          },
          {
            id: 2,
            sessionId: SESSION_ID,
            turnId: 'turn-1',
            type: 'assistant_delta',
            at: 2_000,
            data: { itemId: 'a-1', text: 'Reply 1' },
          },
          {
            id: 3,
            sessionId: SESSION_ID,
            turnId: 'turn-2',
            type: 'accepted',
            at: 5_000,
            data: { itemId: 'u-2', prompt: [{ type: 'text', text: 'Second' }] },
          },
          {
            id: 4,
            sessionId: SESSION_ID,
            turnId: 'turn-2',
            type: 'assistant_delta',
            at: 6_000,
            data: { itemId: 'a-2', text: 'Reply 2' },
          },
        ],
        lastEventId: 4,
        olderCursor: null,
      }),
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(undefined),
        listModelAttempts: vi
          .fn()
          .mockResolvedValue(makePage([turn2Attempt, lateTurn1])),
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const timingByExec = new Map(
      page.events
        .map(
          (ev) =>
            (
              ev.data as {
                update?: {
                  _meta?: {
                    timing?: { executionId?: string; promptId?: string };
                  };
                };
              }
            ).update?._meta?.timing,
        )
        .filter((t): t is { executionId: string; promptId?: string } =>
          Boolean(t?.executionId),
        )
        .map((t) => [t.executionId, t]),
    );
    expect(timingByExec.get(lateTurn1.executionId)?.promptId).toBe('turn-1');
    expect(timingByExec.get(turn2Attempt.executionId)?.promptId).toBe('turn-2');

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const reqs = trajectory.rows.filter((row) => row.kind === 'request');
    expect(reqs).toHaveLength(2);
    // Row order proves lateTurn1 stayed inside turn-1 (1-based turnIndex 1)
    // instead of drifting into turn-2 (turnIndex 2) by its timestamp.
    expect(reqs[0]?.turnIndex).toBe(1);
    expect(reqs[1]?.turnIndex).toBe(2);
  });

  it('propagates hasPersistedAttempts when stats are unavailable and handles degradation, dedup, budget and abort in readManagedTrajectoryAttempts', async () => {
    const a1 = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000031',
    });
    const a2 = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000032',
    });

    // 1. onStatsRead reports hasPersistedAttempts=true even when getStatistics is unsupported,
    //    and managedStatsSummarySupplement honors it.
    const seenMeta: Array<{ hasPersistedAttempts?: boolean } | undefined> = [];
    const statsUnsupported: ManagedDiagnosticStats = {
      schemaVersion: 1,
      sessionId: SESSION_ID,
      readRevision: null,
      sourceSequence: null,
      availability: 'unsupported',
      coverageReasons: [],
      statistics: null,
    };
    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn().mockResolvedValue({
        events: [
          {
            id: 1,
            sessionId: SESSION_ID,
            type: 'accepted',
            at: 1_000,
            data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Hi' }] },
          },
        ],
        lastEventId: 1,
        olderCursor: null,
      }),
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(statsUnsupported),
        listModelAttempts: vi.fn().mockResolvedValue(makePage([a1])),
      },
    } as unknown as ManagedAgentProvider;
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST, {
      onStatsRead: (_stats, meta) => seenMeta.push(meta),
    });
    await client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });
    expect(seenMeta).toEqual([{ hasPersistedAttempts: true }]);
    expect(
      managedStatsSummarySupplement(statsUnsupported, seenMeta[0]),
    ).toEqual({ requestRecordsAvailable: true });
    expect(managedStatsSummarySupplement(statsUnsupported)).toEqual({
      requestRecordsAvailable: false,
    });

    // 2. unsupported / not_recorded degrades cleanly to undefined.
    const unsupportedProv = {
      diagnostics: {
        listModelAttempts: vi
          .fn()
          .mockResolvedValue(makePage([], { availability: 'not_recorded' })),
      },
    } as unknown as ManagedAgentProvider;
    expect(
      await readManagedTrajectoryAttempts(unsupportedProv, SESSION_ID, REQUEST),
    ).toBeUndefined();

    // 3. Deduplicates executionId across pages and stops at budget.
    const dedupFetch = vi
      .fn()
      .mockResolvedValueOnce(
        makePage([a1], { hasMore: true, nextCursor: 'c1' }),
      )
      .mockResolvedValueOnce(
        makePage([a1, a2], { hasMore: true, nextCursor: 'c2' }),
      )
      .mockResolvedValueOnce(
        makePage([
          makeAttempt({ executionId: '00000000-0000-4000-8000-000000000033' }),
        ]),
      );
    const dedupProv = {
      diagnostics: { listModelAttempts: dedupFetch },
    } as unknown as ManagedAgentProvider;
    const collected = await readManagedTrajectoryAttempts(
      dedupProv,
      SESSION_ID,
      REQUEST,
      2,
    );
    expect(dedupFetch).toHaveBeenCalledTimes(2);
    expect(collected?.map((i) => i.executionId)).toEqual([
      a1.executionId,
      a2.executionId,
    ]);

    // 4. Aborted signal discards partial results; non-abort error returns collected prefix.
    const abort = new AbortController();
    const abortFetch = vi
      .fn()
      .mockResolvedValueOnce(
        makePage([a1], { hasMore: true, nextCursor: 'c1' }),
      )
      .mockImplementationOnce(() => {
        abort.abort();
        return Promise.reject(new Error('aborted'));
      });
    expect(
      await readManagedTrajectoryAttempts(
        {
          diagnostics: { listModelAttempts: abortFetch },
        } as unknown as ManagedAgentProvider,
        SESSION_ID,
        { ...REQUEST, signal: abort.signal },
      ),
    ).toBeUndefined();

    const transientFetch = vi
      .fn()
      .mockResolvedValueOnce(
        makePage([a1], { hasMore: true, nextCursor: 'c1' }),
      )
      .mockRejectedValueOnce(new Error('network'));
    expect(
      (
        await readManagedTrajectoryAttempts(
          {
            diagnostics: { listModelAttempts: transientFetch },
          } as unknown as ManagedAgentProvider,
          SESSION_ID,
          REQUEST,
        )
      )?.map((i) => i.executionId),
    ).toEqual([a1.executionId]);
  });

  it('preserves output-only v2 usage when input, cached, and total tokens are all null', async () => {
    const outputOnlyAllNull = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000041',
      inputTokens: null,
      outputTokens: 7,
      cachedTokens: null,
      thoughtsTokens: null,
      totalTokens: null,
    });
    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn().mockResolvedValue({
        events: [
          {
            id: 1,
            sessionId: SESSION_ID,
            turnId: 'turn-1',
            type: 'accepted',
            at: 1_000,
            data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Hi' }] },
          },
          {
            id: 2,
            sessionId: SESSION_ID,
            turnId: 'turn-1',
            type: 'assistant_delta',
            at: 2_300,
            data: { itemId: 'a-1', text: 'Done' },
          },
        ],
        lastEventId: 2,
        olderCursor: null,
      }),
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(undefined),
        listModelAttempts: vi
          .fn()
          .mockResolvedValue(makePage([outputOnlyAllNull])),
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const usageMetas = page.events
      .map(
        (ev) =>
          (ev.data as { update?: { _meta?: Record<string, unknown> } }).update
            ?._meta,
      )
      .filter((m): m is Record<string, unknown> => Boolean(m?.usage));
    expect(usageMetas).toEqual([
      { usage: { outputTokens: 7 }, usageMissing: ['input'] },
    ]);
  });

  it('renders page-1 attempts on page-2 failure without caching the partial walk at the same readRevision', async () => {
    const newer = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000051',
      turnId: 'turn-new',
      startedAt: 5_100,
      at: 5_500,
    });
    const older = makeAttempt({
      executionId: '00000000-0000-4000-8000-000000000052',
      turnId: 'turn-old',
      startedAt: 1_100,
      at: 1_500,
    });
    const stats: ManagedDiagnosticStats = {
      schemaVersion: 1,
      sessionId: SESSION_ID,
      readRevision: '40',
      sourceSequence: '40',
      availability: 'available',
      coverageReasons: [],
      statistics: null,
    };
    const listModelAttempts = vi
      .fn()
      // First walk: page 1 succeeds, page 2 fails transiently (503).
      .mockResolvedValueOnce(
        makePage([newer], { hasMore: true, nextCursor: 'c1' }),
      )
      .mockRejectedValueOnce(new Error('503'))
      // Second walk at the SAME readRevision '40': both pages succeed.
      .mockResolvedValueOnce(
        makePage([newer], { hasMore: true, nextCursor: 'c1' }),
      )
      .mockResolvedValueOnce(makePage([older]));
    const getTranscript = vi
      .fn()
      .mockResolvedValueOnce({
        events: [
          {
            id: 2,
            sessionId: SESSION_ID,
            turnId: 'turn-new',
            type: 'accepted',
            at: 5_000,
            data: { itemId: 'u-2', prompt: [{ type: 'text', text: 'New' }] },
          },
        ],
        lastEventId: 2,
        olderCursor: 'older-1',
      })
      .mockResolvedValue({
        events: [
          {
            id: 1,
            sessionId: SESSION_ID,
            turnId: 'turn-old',
            type: 'accepted',
            at: 1_000,
            data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Old' }] },
          },
        ],
        lastEventId: 1,
        olderCursor: null,
      });
    const provider = {
      storageKey: 'test-managed',
      getTranscript,
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(stats),
        listModelAttempts,
      },
    } as unknown as ManagedAgentProvider;
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);

    const latestPage = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    expect(JSON.stringify(latestPage.events)).toContain(newer.executionId);
    expect(listModelAttempts).toHaveBeenCalledTimes(2);

    // Same readRevision '40': must re-walk because the previous walk failed on page 2.
    const olderPage = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
      cursor: 'older-1',
    });
    expect(listModelAttempts).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(olderPage.events)).toContain(older.executionId);

    // Now the walk completed cleanly at '40': subsequent reads reuse the cache.
    await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
      cursor: 'older-1',
    });
    expect(listModelAttempts).toHaveBeenCalledTimes(4);
  });
});
