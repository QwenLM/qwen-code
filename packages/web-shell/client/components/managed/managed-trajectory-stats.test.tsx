// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { buildTimeline } from '../../trajectory/buildTimeline';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import {
  applyTrajectorySummarySupplement,
  summarizeTrajectory,
} from '../../trajectory/summarizeTrajectory';
import { analyzeTrajectory } from '../../trajectory/trajectory-analysis';
import { ManagedTrajectoryView } from '../../trajectory/ManagedTrajectoryView';
import { TrajectoryPanel } from '../artifacts/TrajectoryPanel';
import {
  createManagedTrajectoryLiveFeed,
  createManagedTrajectoryTranscriptClient,
} from './managed-trajectory';
import { managedStatsSummarySupplement } from './managed-trajectory-stats';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedDiagnosticStats,
} from './managed-agent-provider';

const SESSION_ID = 'sess-v3-1';
const REQUEST = { clientId: 'client-v3' };
const MODEL_KEY = 'a'.repeat(64);

function makeStats(): ManagedDiagnosticStats {
  const bucket = {
    requests: { total: 2, success: 2, error: 0, cancelled: 0, interrupted: 0 },
    tokens: {
      prompt: 3_800,
      candidates: 830,
      total: 4_630,
      cached: 1_200,
      thoughts: 0,
    },
    usageKnown: { prompt: 2, candidates: 2, total: 2, cached: 2, thoughts: 2 },
    latencyMs: 2_800,
    timing: {
      ttftCount: 2,
      totalTtftMs: 720,
      generationCount: 2,
      totalGenerationMs: 2_080,
      throughputOutputTokens: 830,
    },
  };
  return {
    schemaVersion: 1,
    sessionId: SESSION_ID,
    availability: 'available',
    statistics: {
      schemaVersion: 1,
      totals: bucket,
      sources: {
        main: bucket,
        hook: {
          ...bucket,
          requests: {
            total: 0,
            success: 0,
            error: 0,
            cancelled: 0,
            interrupted: 0,
          },
          latencyMs: 0,
        },
        compression: {
          ...bucket,
          requests: {
            total: 0,
            success: 0,
            error: 0,
            cancelled: 0,
            interrupted: 0,
          },
          latencyMs: 0,
        },
      },
      models: [
        {
          key: MODEL_KEY,
          name: 'qwen3.8-max',
          nameTruncated: false,
          metrics: bucket,
        },
      ],
      overflow: {
        ...bucket,
        requests: {
          total: 0,
          success: 0,
          error: 0,
          cancelled: 0,
          interrupted: 0,
        },
        latencyMs: 0,
      },
      modelBreakdownOmitted: false,
      recent: [
        {
          executionId: '00000000-0000-4000-8000-000000000001',
          source: 'main',
          modelKey: MODEL_KEY,
          at: 2_800,
          outcome: 'success',
          durationMs: 1_800,
          ttftMs: 420,
          generationMs: 1_380,
          outputTokens: 540,
          failureKind: null,
          statusCode: null,
          backoffRetryOrdinal: 0,
        },
        {
          executionId: '00000000-0000-4000-8000-000000000002',
          source: 'main',
          modelKey: MODEL_KEY,
          at: 5_400,
          outcome: 'success',
          durationMs: 1_000,
          ttftMs: 300,
          generationMs: 700,
          outputTokens: 290,
          failureKind: null,
          statusCode: null,
          backoffRetryOrdinal: 0,
        },
      ],
      samplesTruncated: false,
    },
  };
}

describe('V3 managed trajectory data completeness & lifecycle', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('projects recorded tool starts, title-only tool pairing, request rows, and session token supplement', async () => {
    const events: ManagedAgentSessionEvent[] = [
      {
        id: 1,
        sessionId: SESSION_ID,
        type: 'accepted',
        at: 1_000,
        data: {
          itemId: 'u-1',
          prompt: [{ type: 'text', text: 'Read note.txt and summarize' }],
        },
      },
      {
        id: 2,
        sessionId: SESSION_ID,
        type: 'tool_requested',
        at: 2_900,
        data: {
          itemId: 't-1',
          toolCallId: 'call-title-only',
          // Title-only tool without an explicit name/toolName (or where
          // projector fell back to title).
          toolName: 'Inspect workspace note',
          title: 'Inspect workspace note',
        },
      },
      {
        id: 3,
        sessionId: SESSION_ID,
        type: 'tool_completed',
        at: 4_300,
        data: {
          itemId: 't-1',
          toolCallId: 'call-title-only',
          toolName: 'Inspect workspace note',
          title: 'Inspect workspace note',
          status: 'completed',
        },
      },
      {
        id: 4,
        sessionId: SESSION_ID,
        type: 'assistant_delta',
        at: 5_450,
        data: { itemId: 'a-1', text: 'Done.' },
      },
    ];
    let capturedStats: ManagedDiagnosticStats | undefined;
    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn().mockResolvedValue({
        events,
        lastEventId: 4,
        olderCursor: null,
      }),
      diagnostics: {
        listActivity: vi.fn().mockResolvedValue({
          sessionId: SESSION_ID,
          kind: 'tools',
          hasMore: false,
          items: [
            {
              invocationId: 'inv-1',
              functionCallId: 'call-title-only',
              toolName: 'read_file',
              requestedAt: 2_900,
              execution: 'success',
              measurements: { executionDurationMs: '777' },
            },
          ],
        }),
        getStatistics: vi.fn().mockResolvedValue(makeStats()),
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST, {
      onStatsRead: (stats) => {
        capturedStats = stats;
      },
    });
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));

    const requests = trajectory.rows.filter((row) => row.kind === 'request');
    expect(requests.length).toBe(2);
    expect(requests[0]?.kind === 'request' && requests[0].model).toBe(
      'qwen3.8-max',
    );
    expect(requests[0]?.kind === 'request' && requests[0].timing).toEqual(
      expect.objectContaining({
        startedAt: 1_000,
        durationMs: 1_800,
        ttftMs: 420,
      }),
    );

    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.block.toolName).toBe('read_file');
    expect(tool?.kind === 'tool' && tool.toolStatus).toBe('success');
    expect(tool?.kind === 'tool' && tool.timing).toEqual({
      durationMs: 777,
      startedAt: 2_900,
    });

    const baseSummary = summarizeTrajectory(trajectory);
    const statsInfo = managedStatsSummarySupplement(capturedStats);
    expect(statsInfo.requestRecordsAvailable).toBe(true);
    const fullSummary = applyTrajectorySummarySupplement(
      baseSummary,
      statsInfo.supplement,
      true,
    );
    expect(fullSummary.requestCount).toBe(2);
    expect(fullSummary.toolCount).toBe(1);
    expect(fullSummary.mainRequestMs).toBe(2_800);
    expect(fullSummary.elapsedMs).toBe(4_400);
    expect(fullSummary.activeMs).toBe(3_577);
    expect(fullSummary.tokens).toEqual({
      input: 3_800,
      output: 830,
      cached: 1_200,
      reports: 2,
      inputReports: 2,
      outputReports: 2,
      complete: 2,
    });

    const timeline = buildTimeline(trajectory, { mode: 'clock' });
    expect(timeline).toBeDefined();
    expect(timeline!.spans.length).toBe(3);

    // History pages must not receive full-session token totals.
    const historySummary = applyTrajectorySummarySupplement(
      baseSummary,
      statsInfo.supplement,
      false,
    );
    expect(historySummary.tokens).toBeUndefined();
  });

  it('signals live overlay reset on turn settlement when activity measurement is unavailable', async () => {
    const settledInfos: Array<{ resetLiveOverlays: boolean } | undefined> = [];
    const provider = {
      storageKey: 'test-managed',
      async *subscribeEvents() {
        yield {
          id: 10,
          sessionId: SESSION_ID,
          type: 'tool_started',
          at: 1_000,
          data: { toolCallId: 'call-1', title: 'Run slow check' },
        };
        yield {
          id: 11,
          sessionId: SESSION_ID,
          type: 'tool_completed',
          at: 2_000,
          data: { toolCallId: 'call-1', status: 'completed' },
        };
        yield {
          id: 12,
          sessionId: SESSION_ID,
          type: 'completed',
          at: 2_100,
          data: {},
        };
      },
      diagnostics: {
        listActivity: vi.fn().mockResolvedValue({
          sessionId: SESSION_ID,
          kind: 'tools',
          hasMore: false,
          items: [],
        }),
      },
    } as unknown as ManagedAgentProvider;

    const feed = createManagedTrajectoryLiveFeed(provider, SESSION_ID, {
      request: REQUEST,
      onTurnSettled: (info) => settledInfos.push(info),
    });
    const frames = [];
    for await (const frame of feed) frames.push(frame);
    expect(frames.length).toBeGreaterThan(0);
    expect(settledInfos).toEqual([{ resetLiveOverlays: true }]);
  });

  it('stops ManagedTrajectoryView SSE subscription when active becomes false', async () => {
    let subscribeCalls = 0;
    let aborted = 0;
    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn().mockResolvedValue({
        events: [],
        lastEventId: 0,
        olderCursor: null,
      }),
      subscribeEvents: vi.fn((_sid: string, opts: { signal?: AbortSignal }) => {
        subscribeCalls += 1;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise<{ value: undefined; done: true }>((resolve) => {
                  if (opts.signal?.aborted) {
                    aborted += 1;
                    resolve({ value: undefined, done: true });
                    return;
                  }
                  opts.signal?.addEventListener('abort', () => {
                    aborted += 1;
                    resolve({ value: undefined, done: true });
                  });
                }),
            };
          },
        };
      }),
    } as unknown as ManagedAgentProvider;

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedTrajectoryView
            provider={provider}
            sessionId={SESSION_ID}
            clientId="client-v3"
            active
          />
        </I18nProvider>,
      );
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(subscribeCalls).toBe(1);
    expect(aborted).toBe(0);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedTrajectoryView
            provider={provider}
            sessionId={SESSION_ID}
            clientId="client-v3"
            active={false}
          />
        </I18nProvider>,
      );
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(aborted).toBe(1);
  });

  it('keeps reader on an older history page when refreshRevision advances', async () => {
    const origOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetHeight',
    );
    const origOffsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetWidth',
    );
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get: () => 900,
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get: () => 600,
    });
    try {
      const loadPage = vi.fn(
        async ({ cursor }: { cursor?: string; limit?: number }) => {
          const index = Number(cursor ?? 0);
          return {
            events: [
              {
                v: 1 as const,
                type: 'session_update' as const,
                data: {
                  sessionId: SESSION_ID,
                  update: {
                    sessionUpdate: 'user_message_chunk',
                    content: { type: 'text', text: `History page ${index}` },
                    _meta: { 'qwen.session.recordId': `rec-${index}` },
                  },
                },
              },
            ],
            hasMore: true,
            nextCursor: String(index + 1),
          };
        },
      );

      const renderPanel = async (refreshRevision: number) => {
        await act(async () => {
          root.render(
            <I18nProvider language="en">
              <TrajectoryPanel
                loadPage={loadPage}
                refreshRevision={refreshRevision}
              />
            </I18nProvider>,
          );
          for (let i = 0; i < 40; i++) await Promise.resolve();
        });
      };

      await renderPanel(0);
      const olderBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-window-older"]',
      );
      expect(olderBtn).toBeTruthy();
      await act(async () => {
        olderBtn!.click();
        for (let i = 0; i < 40; i++) await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="trajectory-window-latest"]'),
      ).toBeTruthy();
      const callsBefore = loadPage.mock.calls.length;

      await renderPanel(1);
      expect(loadPage.mock.calls.length).toBe(callsBefore);
      expect(
        container.querySelector('[data-testid="trajectory-window-latest"]'),
      ).toBeTruthy();
    } finally {
      if (origOffsetHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          'offsetHeight',
          origOffsetHeight,
        );
      }
      if (origOffsetWidth) {
        Object.defineProperty(
          HTMLElement.prototype,
          'offsetWidth',
          origOffsetWidth,
        );
      }
    }
  });

  it('projects only main requests and attaches single-request usage frames when both prompt and candidates are known', async () => {
    const base = makeStats();
    const main = base.statistics!.sources.main;
    const singleMain = {
      ...main,
      requests: {
        total: 1,
        success: 1,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: {
        prompt: 100,
        candidates: 10,
        total: 110,
        cached: 20,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 1,
        candidates: 1,
        total: 1,
        cached: 1,
        thoughts: 0,
      },
      latencyMs: 1_500,
      timing: {
        ttftCount: 1,
        totalTtftMs: 300,
        generationCount: 1,
        totalGenerationMs: 1_200,
        throughputOutputTokens: 10,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...base,
      statistics: {
        ...base.statistics!,
        totals: singleMain,
        sources: { ...base.statistics!.sources, main: singleMain },
        recent: [
          {
            executionId: 'main-exec-1',
            source: 'main',
            modelKey: MODEL_KEY,
            at: 2_500,
            outcome: 'success',
            durationMs: 1_500,
            ttftMs: 300,
            generationMs: 1_200,
            outputTokens: 10,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
          {
            executionId: 'hook-exec-1',
            source: 'hook',
            modelKey: MODEL_KEY,
            at: 2_400,
            outcome: 'success',
            durationMs: 500,
            ttftMs: 100,
            generationMs: 400,
            outputTokens: 5,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
        ],
      },
    };
    const events: ManagedAgentSessionEvent[] = [
      {
        id: 1,
        sessionId: SESSION_ID,
        type: 'accepted',
        at: 1_000,
        data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Ask' }] },
      },
      {
        id: 2,
        sessionId: SESSION_ID,
        type: 'assistant_delta',
        at: 2_600,
        data: { itemId: 'a-1', text: 'Answer' },
      },
    ];
    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn().mockResolvedValue({
        events,
        lastEventId: 2,
        olderCursor: null,
      }),
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(stats),
      },
    } as unknown as ManagedAgentProvider;
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    expect(JSON.stringify(page.events)).not.toContain('hook-exec-1');
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const requests = trajectory.rows.filter((row) => row.kind === 'request');
    expect(requests.length).toBe(1);
    const request = requests[0]!;
    expect(request.kind === 'request' && request.executionId).toBe(
      'main-exec-1',
    );
    expect(request.kind === 'request' && request.usage).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      cachedTokens: 20,
    });
    expect(summarizeTrajectory(trajectory).tokens).toEqual({
      input: 100,
      output: 10,
      cached: 20,
      reports: 1,
      inputReports: 1,
      outputReports: 1,
      complete: 1,
    });
  });

  it('falls back to the single-request aggregate for a normalized v1 attempt with null token keys', async () => {
    const base = makeStats();
    const main = base.statistics!.sources.main;
    const singleMain = {
      ...main,
      requests: {
        total: 1,
        success: 1,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: {
        prompt: 100,
        candidates: 10,
        total: 110,
        cached: 20,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 1,
        candidates: 1,
        total: 1,
        cached: 1,
        thoughts: 0,
      },
      latencyMs: 1_500,
      timing: {
        ttftCount: 1,
        totalTtftMs: 300,
        generationCount: 1,
        totalGenerationMs: 1_200,
        throughputOutputTokens: 10,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...base,
      statistics: {
        ...base.statistics!,
        totals: singleMain,
        sources: { ...base.statistics!.sources, main: singleMain },
        recent: [
          {
            executionId: '00000000-0000-4000-8000-000000000001',
            source: 'main',
            modelKey: MODEL_KEY,
            at: 2_500,
            outcome: 'success',
            durationMs: 1_500,
            ttftMs: 300,
            generationMs: 1_200,
            outputTokens: 10,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
        ],
      },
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
            data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Ask' }] },
          },
          {
            id: 2,
            sessionId: SESSION_ID,
            type: 'assistant_delta',
            at: 2_600,
            data: { itemId: 'a-1', text: 'Answer' },
          },
        ],
        lastEventId: 2,
        olderCursor: null,
      }),
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(stats),
        listModelAttempts: vi.fn().mockResolvedValue({
          schemaVersion: 1,
          sessionId: SESSION_ID,
          scope: 'self',
          readRevision: '10',
          coveredThroughSequence: '10',
          availability: 'available',
          coverageReasons: [],
          items: [
            {
              executionId: '00000000-0000-4000-8000-000000000001',
              source: 'main',
              modelKey: MODEL_KEY,
              startedAt: 1_000,
              at: 2_500,
              outcome: 'success',
              durationMs: 1_500,
              ttftMs: 300,
              generationMs: 1_200,
              firstVisibleOffsetMs: null,
              model: 'qwen-test',
              turnId: null,
              attemptId: null,
              inputTokens: null,
              outputTokens: 10,
              cachedTokens: null,
              thoughtsTokens: null,
              totalTokens: null,
              failureKind: null,
              statusCode: null,
              backoffRetryOrdinal: 0,
            },
          ],
          hasMore: false,
          nextCursor: null,
        }),
      },
    } as unknown as ManagedAgentProvider;
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const requests = trajectory.rows.filter((row) => row.kind === 'request');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.kind === 'request' && requests[0].usage).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      cachedTokens: 20,
    });
  });

  it('partitions requests across pages by start time using cached newer-page bounds without gaps or duplicates', async () => {
    const base = makeStats();
    const main = base.statistics!.sources.main;
    const singleMain = {
      ...main,
      requests: {
        total: 3,
        success: 3,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
    };
    const sample = (executionId: string, startedAt: number, at: number) => ({
      executionId,
      source: 'main' as const,
      modelKey: MODEL_KEY,
      at,
      outcome: 'success' as const,
      durationMs: at - startedAt,
      ttftMs: 420,
      generationMs: 2_080,
      outputTokens: 540,
      failureKind: null,
      statusCode: null,
      backoffRetryOrdinal: 0,
    });
    const stats: ManagedDiagnosticStats = {
      ...base,
      statistics: {
        ...base.statistics!,
        totals: singleMain,
        sources: { ...base.statistics!.sources, main: singleMain },
        recent: [
          // Starts inside the older page (3500) and completes in the latest
          // page range (6000): start-time ownership keeps it on older only.
          sample('crossing-exec', 3_500, 6_000),
          // Starts and completes inside the timestamp gap between the older
          // page's last event (4000) and the latest page's first (6000).
          sample('gap-exec', 4_001, 5_500),
          // Starts inside the newest page (6500): owned by the newest page.
          sample('latest-exec', 6_500, 6_800),
        ],
      },
    };
    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn(async (_sid: string, opts: { before?: string }) => {
        if (!opts.before) {
          return {
            events: [
              {
                id: 10,
                sessionId: SESSION_ID,
                type: 'accepted',
                at: 6_000,
                data: {
                  itemId: 'u-latest',
                  prompt: [{ type: 'text', text: 'Latest' }],
                },
              },
              {
                id: 11,
                sessionId: SESSION_ID,
                type: 'assistant_delta',
                at: 7_000,
                data: { itemId: 'a-latest', text: 'Done' },
              },
            ],
            lastEventId: 11,
            olderCursor: 'older-1',
          };
        }
        return {
          events: [
            {
              id: 1,
              sessionId: SESSION_ID,
              type: 'accepted',
              at: 3_000,
              data: {
                itemId: 'u-older',
                prompt: [{ type: 'text', text: 'Older' }],
              },
            },
            {
              id: 2,
              sessionId: SESSION_ID,
              type: 'assistant_delta',
              at: 4_000,
              data: { itemId: 'a-older', text: 'Old answer' },
            },
          ],
          lastEventId: 2,
          olderCursor: null,
        };
      }),
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(stats),
      },
    } as unknown as ManagedAgentProvider;
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);
    const latest = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    expect(latest.nextCursor).toBe('older-1');
    const older = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
      cursor: 'older-1',
    });
    expect(JSON.stringify(latest.events)).not.toContain('crossing-exec');
    expect(JSON.stringify(latest.events)).not.toContain('gap-exec');
    expect(JSON.stringify(latest.events)).toContain('latest-exec');
    expect(JSON.stringify(older.events)).toContain('crossing-exec');
    expect(JSON.stringify(older.events)).toContain('gap-exec');
    expect(JSON.stringify(older.events)).not.toContain('latest-exec');

    const olderTrajectory = buildTrajectory(
      projectTrajectoryWindow(older.events),
    );
    const olderRequests = olderTrajectory.rows.filter(
      (row) => row.kind === 'request',
    );
    expect(
      olderRequests.map((row) => row.kind === 'request' && row.executionId),
    ).toEqual(['crossing-exec', 'gap-exec']);
    expect(
      olderRequests[0]?.kind === 'request' && olderRequests[0].timing.startedAt,
    ).toBe(3_500);
    expect(
      olderRequests[1]?.kind === 'request' && olderRequests[1].timing.startedAt,
    ).toBe(4_001);
  });

  it('reuses the newest-first attempts walk across older page reads until the revision changes', async () => {
    const base = makeStats();
    const stats = { ...base, readRevision: '40' };
    const attempt = {
      executionId: '00000000-0000-4000-8000-000000000001',
      source: 'main' as const,
      modelKey: MODEL_KEY,
      startedAt: 1_000,
      at: 1_500,
      outcome: 'success' as const,
      durationMs: 500,
      ttftMs: 100,
      generationMs: 400,
      firstVisibleOffsetMs: null,
      model: 'qwen-test',
      turnId: null,
      attemptId: null,
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 15,
      failureKind: null,
      statusCode: null,
      backoffRetryOrdinal: 0,
    };
    const listModelAttempts = vi.fn().mockResolvedValue({
      schemaVersion: 1,
      sessionId: SESSION_ID,
      scope: 'self',
      readRevision: '40',
      coveredThroughSequence: '40',
      availability: 'available',
      coverageReasons: [],
      items: [attempt],
      hasMore: false,
      nextCursor: null,
    });
    const getTranscript = vi
      .fn()
      .mockResolvedValueOnce({
        events: [
          {
            id: 1,
            sessionId: SESSION_ID,
            type: 'accepted',
            at: 1_000,
            data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Ask' }] },
          },
          {
            id: 2,
            sessionId: SESSION_ID,
            type: 'assistant_delta',
            at: 2_000,
            data: { itemId: 'a-1', text: 'Answer' },
          },
        ],
        lastEventId: 2,
        olderCursor: 'older-1',
      })
      .mockResolvedValue({
        events: [
          {
            id: 3,
            sessionId: SESSION_ID,
            type: 'accepted',
            at: 8_000,
            data: { itemId: 'u-0', prompt: [{ type: 'text', text: 'Old' }] },
          },
        ],
        lastEventId: 3,
        olderCursor: null,
      });
    const getStatistics = vi.fn().mockResolvedValue(stats);
    const provider = {
      storageKey: 'test-managed',
      getTranscript,
      diagnostics: { getStatistics, listModelAttempts },
    } as unknown as ManagedAgentProvider;
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);
    await client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });
    expect(listModelAttempts).toHaveBeenCalledTimes(1);
    await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
      cursor: 'older-1',
    });
    expect(getTranscript).toHaveBeenCalledTimes(2);
    expect(listModelAttempts).toHaveBeenCalledTimes(1);

    getStatistics.mockResolvedValue({ ...stats, readRevision: '41' });
    await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
      cursor: 'older-1',
    });
    expect(listModelAttempts).toHaveBeenCalledTimes(2);
  });

  it('retries the attempts walk on the next page after a failed walk at the same revision', async () => {
    const base = makeStats();
    const stats = { ...base, readRevision: '40' };
    const attempt = {
      executionId: '00000000-0000-4000-8000-000000000001',
      source: 'main' as const,
      modelKey: MODEL_KEY,
      startedAt: 1_000,
      at: 1_500,
      outcome: 'success' as const,
      durationMs: 500,
      ttftMs: 100,
      generationMs: 400,
      firstVisibleOffsetMs: null,
      model: 'qwen-test',
      turnId: null,
      attemptId: null,
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 15,
      failureKind: null,
      statusCode: null,
      backoffRetryOrdinal: 0,
    };
    const listModelAttempts = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue({
        schemaVersion: 1,
        sessionId: SESSION_ID,
        scope: 'self',
        readRevision: '40',
        coveredThroughSequence: '40',
        availability: 'available',
        coverageReasons: [],
        items: [attempt],
        hasMore: false,
        nextCursor: null,
      });
    const getTranscript = vi
      .fn()
      .mockResolvedValueOnce({
        events: [
          {
            id: 1,
            sessionId: SESSION_ID,
            type: 'accepted',
            at: 1_000,
            data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Ask' }] },
          },
          {
            id: 2,
            sessionId: SESSION_ID,
            type: 'assistant_delta',
            at: 2_000,
            data: { itemId: 'a-1', text: 'Answer' },
          },
        ],
        lastEventId: 2,
        olderCursor: 'older-1',
      })
      .mockResolvedValue({
        events: [
          {
            id: 3,
            sessionId: SESSION_ID,
            type: 'accepted',
            at: 8_000,
            data: { itemId: 'u-0', prompt: [{ type: 'text', text: 'Old' }] },
          },
        ],
        lastEventId: 3,
        olderCursor: null,
      });
    const seen: boolean[] = [];
    const provider = {
      storageKey: 'test-managed',
      getTranscript,
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(stats),
        listModelAttempts,
      },
    } as unknown as ManagedAgentProvider;
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST, {
      onStatsRead: (_stats, meta) => seen.push(meta.hasPersistedAttempts),
    });
    await client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });
    expect(listModelAttempts).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([false]);
    await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
      cursor: 'older-1',
    });
    expect(listModelAttempts).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([false, true]);
  });

  it('paginates durable listModelAttempts (>20) and unlocks P4 per-request token, context, and growth insights', async () => {
    const events: ManagedAgentSessionEvent[] = [
      {
        id: 1,
        sessionId: SESSION_ID,
        turnId: 'turn-1',
        type: 'accepted',
        at: 1_000,
        data: { itemId: 'u-1', prompt: [{ type: 'text', text: 'Turn 1' }] },
      },
      {
        id: 2,
        sessionId: SESSION_ID,
        turnId: 'turn-1',
        type: 'assistant_delta',
        at: 15_000,
        data: { itemId: 'a-1', text: 'Done 1' },
      },
      {
        id: 3,
        sessionId: SESSION_ID,
        turnId: 'turn-2',
        type: 'accepted',
        at: 20_000,
        data: { itemId: 'u-2', prompt: [{ type: 'text', text: 'Turn 2' }] },
      },
      {
        id: 4,
        sessionId: SESSION_ID,
        turnId: 'turn-2',
        type: 'assistant_delta',
        at: 40_000,
        data: { itemId: 'a-2', text: 'Done 2' },
      },
    ];

    // 22 durable attempts across 2 pages; attempt #22 jumps context 4x to trigger a P4 growth insight.
    const allAttempts = Array.from({ length: 22 }, (_, i) => {
      const idx = i + 1;
      const turnId = idx <= 12 ? 'turn-1' : 'turn-2';
      const startedAt =
        turnId === 'turn-1' ? 1_000 + idx * 1_000 : 20_000 + (idx - 12) * 1_000;
      const inputTokens = idx === 22 ? 12_000 : 2_000 + idx * 50;
      return {
        executionId: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
        source: 'main' as const,
        modelKey: MODEL_KEY,
        startedAt,
        at: startedAt + 500,
        outcome: 'success' as const,
        durationMs: 500,
        ttftMs: 100,
        generationMs: 400,
        firstVisibleOffsetMs: 110,
        model: 'qwen3.8-max',
        turnId,
        attemptId: `att-${idx}`,
        inputTokens,
        outputTokens: 200,
        cachedTokens: 1_000,
        thoughtsTokens: 20,
        totalTokens: inputTokens + 200,
        failureKind: null,
        statusCode: null,
        backoffRetryOrdinal: 0,
      };
    });

    const listModelAttempts = vi.fn(
      async (_sid: string, opts: { cursor?: string }) => {
        if (!opts.cursor) {
          return {
            schemaVersion: 1 as const,
            sessionId: SESSION_ID,
            scope: 'self' as const,
            readRevision: '40',
            coveredThroughSequence: '40',
            availability: 'available' as const,
            coverageReasons: [],
            items: allAttempts.slice(10).reverse(),
            hasMore: true,
            nextCursor: 'page-2',
          };
        }
        return {
          schemaVersion: 1 as const,
          sessionId: SESSION_ID,
          scope: 'self' as const,
          readRevision: '40',
          coveredThroughSequence: '40',
          availability: 'available' as const,
          coverageReasons: [],
          items: allAttempts.slice(0, 10).reverse(),
          hasMore: false,
          nextCursor: null,
        };
      },
    );

    const provider = {
      storageKey: 'test-managed',
      getTranscript: vi.fn().mockResolvedValue({
        events,
        lastEventId: 4,
        olderCursor: null,
      }),
      diagnostics: {
        getStatistics: vi.fn().mockResolvedValue(makeStats()),
        listModelAttempts,
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST);
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    expect(listModelAttempts).toHaveBeenCalledTimes(2);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    const requests = trajectory.rows.filter((row) => row.kind === 'request');
    expect(requests).toHaveLength(22);
    expect(
      requests.filter((row) => row.kind === 'request' && row.turnIndex === 1),
    ).toHaveLength(12);
    expect(
      requests.filter((row) => row.kind === 'request' && row.turnIndex === 2),
    ).toHaveLength(10);
    expect(
      requests[0]?.kind === 'request' &&
        requests[0].timing.firstVisibleOffsetMs,
    ).toBe(110);

    const analysis = analyzeTrajectory(trajectory.rows);
    expect(analysis.tokens).toHaveLength(22);
    expect(analysis.tokens.every((point) => point.value !== undefined)).toBe(
      true,
    );
    expect(analysis.context[21]?.value).toBe(12_000);
    expect(analysis.insights).toContainEqual(
      expect.objectContaining({
        kind: 'growth',
        evidence: '#22 · 3050 → 12000',
      }),
    );
  });
});
