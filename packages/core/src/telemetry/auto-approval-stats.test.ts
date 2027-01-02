/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  AutoApprovalReviews,
  type AutoApprovalSnapshot,
} from '../permissions/auto-approval.js';
import {
  aggregateAutoApprovalStats,
  AutoApprovalStatsStore,
} from './auto-approval-stats.js';
import { EVENT_API_RESPONSE } from './constants.js';
import { UiTelemetryService } from './uiTelemetry.js';

const snapshot = (
  overrides: Partial<AutoApprovalSnapshot> = {},
): AutoApprovalSnapshot => ({
  id: 'review-1',
  source: 'classifier',
  result: 'reviewing',
  stages: [
    {
      stage: 'fast',
      model: 'fast-model',
      status: 'running',
      startedAt: 1,
    },
  ],
  ...overrides,
});

describe('aggregateAutoApprovalStats', () => {
  it('counts sources, results, stages, duration, and complete token totals', () => {
    const stats = aggregateAutoApprovalStats([
      {
        toolCallId: 'call-fast',
        snapshot: snapshot({
          id: 'fast-path',
          source: 'fast-path:non-shell',
          result: 'approved',
          durationMs: 4,
          stages: [],
        }),
      },
      {
        toolCallId: 'call-classifier',
        snapshot: snapshot({
          id: 'classifier',
          result: 'blocked',
          durationMs: 9,
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'completed',
              startedAt: 1,
              durationMs: 2,
              inputTokens: 10,
              outputTokens: 0,
              totalTokens: 10,
            },
            {
              stage: 'thinking',
              model: 'thinking-model',
              status: 'unavailable',
              startedAt: 3,
              durationMs: 7,
              inputTokens: 20,
              outputTokens: 2,
              totalTokens: 22,
            },
            {
              stage: 'main',
              model: 'main-model',
              status: 'completed',
              startedAt: 10,
              durationMs: 3,
              inputTokens: 30,
              outputTokens: 4,
              totalTokens: 34,
            },
          ],
        }),
      },
      {
        toolCallId: 'call-fallback',
        snapshot: snapshot({
          id: 'fallback',
          source: 'fallback',
          result: 'fallback',
          durationMs: 5,
          stages: [],
        }),
      },
      {
        toolCallId: 'call-cancelled',
        snapshot: snapshot({
          id: 'cancelled',
          result: 'cancelled',
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'cancelled',
              startedAt: 1,
            },
          ],
        }),
      },
    ]);

    expect(stats).toEqual({
      reviewCount: 4,
      fastPathCount: 1,
      noModelCount: 2,
      classifierStageCounts: { fast: 2, thinking: 1, main: 1 },
      approvedCount: 1,
      reviewingCount: 0,
      blockedCount: 1,
      fallbackCount: 1,
      cancelledCount: 1,
      unavailableCount: 1,
      incompleteCount: 0,
      totalDurationMs: 18,
      tokens: {
        inputTokens: 60,
        outputTokens: 6,
        totalTokens: 66,
      },
    });
  });

  it('keeps missing token totals unknown while preserving real zero', () => {
    const stats = aggregateAutoApprovalStats([
      {
        toolCallId: 'call-zero',
        snapshot: snapshot({
          id: 'zero',
          result: 'approved',
          stages: [
            {
              stage: 'fast',
              model: 'model',
              status: 'completed',
              startedAt: 1,
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
            },
          ],
        }),
      },
      {
        toolCallId: 'call-unknown',
        snapshot: snapshot({
          id: 'unknown',
          result: 'approved',
          stages: [
            {
              stage: 'fast',
              model: 'model',
              status: 'completed',
              startedAt: 1,
              outputTokens: 2,
            },
          ],
        }),
      },
    ]);

    expect(stats.tokens).toEqual({
      inputTokens: 0,
      outputTokens: 2,
      totalTokens: 0,
    });
  });
});

describe('AutoApprovalStatsStore', () => {
  it('deduplicates by tool call and review id and ignores an old reviewing frame', () => {
    const store = new AutoApprovalStatsStore();
    expect(store.record('call-1', snapshot({ stages: [] }))).toBe(true);
    expect(store.stats().incompleteCount).toBe(1);
    expect(store.record('call-1', snapshot())).toBe(true);
    expect(
      store.record(
        'call-1',
        snapshot({
          result: 'approved',
          durationMs: 12,
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'completed',
              startedAt: 1,
              durationMs: 12,
              inputTokens: 1,
              outputTokens: 2,
              totalTokens: 3,
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(store.record('call-1', snapshot())).toBe(false);
    expect(store.record('call-2', snapshot())).toBe(true);
    expect(store.stats()).toMatchObject({
      reviewCount: 2,
      approvedCount: 1,
      reviewingCount: 1,
      incompleteCount: 1,
      classifierStageCounts: { fast: 2, thinking: 0, main: 0 },
      totalDurationMs: 12,
      tokens: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    });
  });

  it('replaces stage frames but counts a second review of the same call', () => {
    const store = new AutoApprovalStatsStore();
    const reviews = new AutoApprovalReviews(
      () => {},
      (req, frame) => store.record(req.callId, frame),
    );
    const request = {
      callId: 'one',
      name: 'read_file',
      args: {},
      isClientInitiated: false,
      prompt_id: 'p',
    };
    const review = reviews.start(request);
    const { signal } = new AbortController();
    review.begin('fast', 'first', signal);
    review.end('completed');
    review.begin('thinking', 'second', signal);
    review.end('completed');
    review.finish(
      { via: 'fallback', reason: 'consecutive_unavailable' },
      { kind: 'fallback', reason: 'consecutive_unavailable' },
    );
    reviews.allow(request, true);
    expect(store.stats()).toMatchObject({
      reviewCount: 2,
      approvedCount: 1,
      fallbackCount: 1,
      unavailableCount: 1,
      classifierStageCounts: { fast: 1, thinking: 1, main: 0 },
      incompleteCount: 0,
    });
    expect(store.stats()).not.toHaveProperty('tokens');
  });

  it('copies snapshots and rejects invalid ownership or metrics', () => {
    const store = new AutoApprovalStatsStore();
    const original = snapshot({ result: 'approved' });
    expect(store.record('call-1', original)).toBe(true);
    original.stages[0].status = 'completed';
    original.result = 'blocked';
    const before = store.stats();
    expect(before).toMatchObject({
      approvedCount: 1,
      blockedCount: 0,
      incompleteCount: 1,
    });
    expect(before).not.toHaveProperty('tokens');
    expect(store.record(' ', original)).toBe(false);
    for (const invalid of [
      { durationMs: -1 },
      { source: 'constructor' },
      { result: 'constructor' },
      { stages: [{ ...original.stages[0], status: 'constructor' }] },
      { stages: [{ ...original.stages[0], stage: 'constructor' }] },
      { stages: [{ ...original.stages[0], startedAt: -1 }] },
      { stages: [{ ...original.stages[0], durationMs: -1 }] },
      { stages: [{ ...original.stages[0], inputTokens: -1 }] },
      { stages: [{ ...original.stages[0], outputTokens: -1 }] },
      { stages: [{ ...original.stages[0], totalTokens: 1.5 }] },
    ]) {
      expect(
        store.record('call-2', {
          ...original,
          ...invalid,
        } as AutoApprovalSnapshot),
      ).toBe(false);
      expect(store.stats()).toEqual(before);
    }
  });
});

describe('UiTelemetryService AUTO approval stats', () => {
  it('attributes shell fast paths to the session that started the review', () => {
    let session = 'scheduler-a';
    const uiTelemetryService = new UiTelemetryService();
    const reviews = new AutoApprovalReviews(
      () => {},
      (req, frame, owner) =>
        uiTelemetryService.recordAutoApproval(owner!, req.callId, frame),
      () => session,
    );
    const review = reviews.start({
      callId: 'shell',
      name: 'run_shell_command',
      args: {},
      isClientInitiated: false,
      prompt_id: 'p1',
    });
    session = 'scheduler-b';
    review.finish({ via: 'fast-path:shell' }, { kind: 'approved' });
    expect(
      uiTelemetryService.getAutoApprovalStatsForSession('scheduler-a'),
    ).toMatchObject({
      reviewCount: 1,
      fastPathCount: 1,
      approvedCount: 1,
      noModelCount: 1,
    });
    expect(
      uiTelemetryService.getAutoApprovalStatsForSession(session).reviewCount,
    ).toBe(0);
    uiTelemetryService.removeSession('scheduler-a');
  });

  it('isolates sessions and leaves generic telemetry untouched', () => {
    const service = new UiTelemetryService();
    const auto = snapshot({
      result: 'approved',
      durationMs: 7,
      stages: [
        {
          stage: 'fast',
          model: 'fast-model',
          status: 'completed',
          startedAt: 100,
          durationMs: 5,
          inputTokens: 11,
          outputTokens: 2,
          totalTokens: 13,
        },
      ],
    });
    const noModelAuto = snapshot({
      result: 'approved',
      durationMs: 7,
      stages: [],
    });

    expect(service.recordAutoApproval('session-a', 'call-1', noModelAuto)).toBe(
      true,
    );
    expect(service.recordAutoApproval('session-b', 'call-1', auto)).toBe(true);
    expect(
      service.getAutoApprovalStatsForSession('session-a'),
    ).not.toHaveProperty('tokens');
    expect(service.getMetricsForSession('session-a').models).toEqual({});
    expect(service.getMetricsForSession('session-b').models).toEqual({});

    service.addEvent(
      {
        'event.name': EVENT_API_RESPONSE,
        'event.timestamp': new Date().toISOString(),
        response_id: 'response-1',
        model: 'main-model',
        duration_ms: 100,
        input_token_count: 10,
        output_token_count: 20,
        total_token_count: 30,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        execution_id: 'execution-1',
        prompt_id: 'prompt-1',
      } as Parameters<UiTelemetryService['addEvent']>[0],
      'session-a',
    );
    const metricsBefore = structuredClone(
      service.getMetricsForSession('session-a'),
    );
    expect(
      service.recordAutoApproval(
        'session-a',
        'call-2',
        snapshot({
          id: 'review-2',
          result: 'approved',
          durationMs: 9,
          stages: auto.stages,
        }),
      ),
    ).toBe(true);

    expect(service.getAutoApprovalStatsForSession('session-a')).toMatchObject({
      reviewCount: 2,
      approvedCount: 2,
      totalDurationMs: 16,
      tokens: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
    });
    expect(service.getAutoApprovalStatsForSession('session-b')).toMatchObject({
      reviewCount: 1,
      approvedCount: 1,
    });
    expect(service.getMetricsForSession('session-a')).toEqual(metricsBefore);
    expect(service.getMetricsForSession('session-a').models).toEqual({
      'main-model': expect.objectContaining({
        api: expect.objectContaining({ totalRequests: 1 }),
        tokens: expect.objectContaining({
          prompt: 10,
          candidates: 20,
          total: 30,
        }),
      }),
    });
  });

  it('rejects AUTO snapshots for a closed session', () => {
    const service = new UiTelemetryService();
    service.removeSession('session-closed');
    expect(
      service.recordAutoApproval(
        'session-closed',
        'call-1',
        snapshot({ result: 'approved', stages: [] }),
      ),
    ).toBe(false);
    expect(
      service.getAutoApprovalStatsForSession('session-closed').reviewCount,
    ).toBe(0);
  });

  it('restores and clears session AUTO state with replay lifecycle', () => {
    const service = new UiTelemetryService();
    service.recordAutoApproval(
      'session-a',
      'call-a',
      snapshot({ result: 'approved', stages: [] }),
    );
    service.recordAutoApproval(
      'outgoing',
      'call-a',
      snapshot({ result: 'cancelled' }),
    );
    service.recordAutoApproval('bystander', 'call-a', snapshot());
    const replay = service.snapshotForReplay('session-a', 'outgoing');
    service.resetSession('outgoing');
    service.recordAutoApproval(
      'session-a',
      'call-b',
      snapshot({ id: 'review-2', result: 'blocked', stages: [] }),
    );
    service.restoreFromReplaySnapshot(replay);
    expect(service.getAutoApprovalStatsForSession('session-a')).toMatchObject({
      reviewCount: 1,
      approvedCount: 1,
      blockedCount: 0,
    });

    service.resetSession('session-a');
    expect(
      service.getAutoApprovalStatsForSession('session-a').reviewCount,
    ).toBe(0);
    expect(
      service.getAutoApprovalStatsForSession('outgoing').cancelledCount,
    ).toBe(1);
    service.removeSession('outgoing');
    expect(service.getAutoApprovalStatsForSession('outgoing').reviewCount).toBe(
      0,
    );
    expect(
      service.getAutoApprovalStatsForSession('bystander').reviewingCount,
    ).toBe(1);
  });

  it('counts circuit-breaker classifier_unavailable fallbacks and forwards AutoApprovalReviews snapshots', () => {
    const service = new UiTelemetryService();
    const reviews = new AutoApprovalReviews(
      () => {},
      (request, snap) =>
        service.recordAutoApproval('session-live', request.callId, snap),
    );
    const req = {
      callId: 'call-breaker',
      name: 'run_shell_command',
      args: {},
      isClientInitiated: false,
      prompt_id: 'p1',
    };
    const review = reviews.start(req);
    review.finish(
      { via: 'fallback', reason: 'classifier_unavailable' },
      { kind: 'fallback', reason: 'classifier_unavailable' },
    );

    expect(
      service.getAutoApprovalStatsForSession('session-live'),
    ).toMatchObject({
      reviewCount: 1,
      noModelCount: 1,
      fallbackCount: 1,
      unavailableCount: 1,
    });
  });
});
