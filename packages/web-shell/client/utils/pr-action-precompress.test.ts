/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PR_ACTION_MODEL_SWITCH_PRECOMPRESS_RATIO,
  DEFAULT_PR_ACTION_PRECOMPRESS_COOLDOWN_MS,
  DEFAULT_PR_ACTION_PRECOMPRESS_RATIO,
  MAX_PR_ACTION_PRECOMPRESS_RATIO,
  MIN_PR_ACTION_PRECOMPRESS_RATIO,
  clampPrecompressRatio,
  clearPrActionPrecompressCooldown,
  computeContextUsageRatio,
  getLastPrActionPrecompressAt,
  recordPrActionPrecompressAt,
  resolveDaemonPrActionCompactSession,
  runPrActionPrecompress,
  shouldPrecompressBeforePrAction,
  withPrActionPrecompress,
  type PrActionPrecompressPhase,
  type PrActionPrecompressResult,
} from './pr-action-precompress';

afterEach(() => {
  clearPrActionPrecompressCooldown();
  vi.useRealTimers();
});

describe('pr-action-precompress', () => {
  it('clamps thresholds to [0.2, 0.95] and computes context usage ratios safely', () => {
    expect(clampPrecompressRatio(undefined, 0.65)).toBe(0.65);
    expect(clampPrecompressRatio(Number.NaN, 0.65)).toBe(0.65);
    expect(clampPrecompressRatio(0.05, 0.65)).toBe(
      MIN_PR_ACTION_PRECOMPRESS_RATIO,
    );
    expect(clampPrecompressRatio(1.4, 0.65)).toBe(
      MAX_PR_ACTION_PRECOMPRESS_RATIO,
    );
    expect(clampPrecompressRatio(0.5, 0.65)).toBe(0.5);

    expect(computeContextUsageRatio(330_000, 1_000_000)).toBeCloseTo(0.33);
    expect(computeContextUsageRatio(0, 128_000)).toBe(0);
    expect(computeContextUsageRatio(-1, 128_000)).toBeUndefined();
    expect(computeContextUsageRatio(100, 0)).toBeUndefined();
    expect(computeContextUsageRatio(undefined, 128_000)).toBeUndefined();
  });

  it('triggers on regular long context (>= 0.65) and cold-cache model switch (>= 0.35)', () => {
    expect(
      shouldPrecompressBeforePrAction({
        contextUsageRatio: DEFAULT_PR_ACTION_PRECOMPRESS_RATIO,
      }),
    ).toEqual({
      shouldCompress: true,
      reason: 'context_ratio',
      contextUsageRatio: 0.65,
      effectiveThreshold: 0.65,
    });

    // Below 0.65 without model switch -> skip
    expect(
      shouldPrecompressBeforePrAction({
        contextUsageRatio: 0.4,
        modelSwitchedSinceLastTurn: false,
      }),
    ).toEqual({
      shouldCompress: false,
      reason: 'below_threshold',
      contextUsageRatio: 0.4,
      effectiveThreshold: 0.65,
    });

    // At 0.35 with model switch -> trigger cold-cache protection
    expect(
      shouldPrecompressBeforePrAction({
        contextUsageRatio: DEFAULT_PR_ACTION_MODEL_SWITCH_PRECOMPRESS_RATIO,
        modelSwitchedSinceLastTurn: true,
      }),
    ).toEqual({
      shouldCompress: true,
      reason: 'model_switch_cold_cache',
      contextUsageRatio: 0.35,
      effectiveThreshold: 0.35,
    });

    // Below 0.35 even with model switch -> skip
    expect(
      shouldPrecompressBeforePrAction({
        contextUsageRatio: 0.34,
        modelSwitchedSinceLastTurn: true,
      }),
    ).toEqual({
      shouldCompress: false,
      reason: 'below_threshold',
      contextUsageRatio: 0.34,
      effectiveThreshold: 0.35,
    });

    // Supports deriving ratio from tokenCount / contextWindow
    expect(
      shouldPrecompressBeforePrAction({
        tokenCount: 330_000,
        contextWindow: 500_000,
      }),
    ).toMatchObject({
      shouldCompress: true,
      reason: 'context_ratio',
    });
  });

  it('skips when disabled, session is busy, context usage is missing, or inside cooldown window', () => {
    expect(
      shouldPrecompressBeforePrAction({
        enabled: false,
        contextUsageRatio: 0.9,
      }),
    ).toEqual({ shouldCompress: false, reason: 'disabled' });

    expect(
      shouldPrecompressBeforePrAction({
        sessionIdle: false,
        contextUsageRatio: 0.9,
      }),
    ).toEqual({ shouldCompress: false, reason: 'session_busy' });

    expect(
      shouldPrecompressBeforePrAction({
        sessionIdle: true,
      }),
    ).toEqual({ shouldCompress: false, reason: 'missing_context_usage' });

    expect(
      shouldPrecompressBeforePrAction({
        contextUsageRatio: -0.1,
      }),
    ).toEqual({ shouldCompress: false, reason: 'missing_context_usage' });

    const store = new Map<string, number>();
    recordPrActionPrecompressAt('sess-1', '/repo/a/', 1_000_000, store);
    // Inside 5-minute cooldown window (path trailing slash normalized)
    const inCooldown = shouldPrecompressBeforePrAction({
      sessionId: 'sess-1',
      workspaceCwd: '/repo/a',
      contextUsageRatio: 0.85,
      cooldownStore: store,
      nowMs: 1_000_000 + 60_000,
    });
    expect(inCooldown).toEqual({
      shouldCompress: false,
      reason: 'cooldown',
      contextUsageRatio: 0.85,
      cooldownRemainingMs: DEFAULT_PR_ACTION_PRECOMPRESS_COOLDOWN_MS - 60_000,
    });

    // At exact cooldown boundary -> eligible again
    const afterCooldown = shouldPrecompressBeforePrAction({
      sessionId: 'sess-1',
      workspaceCwd: '/repo/a',
      contextUsageRatio: 0.85,
      cooldownStore: store,
      nowMs: 1_000_000 + DEFAULT_PR_ACTION_PRECOMPRESS_COOLDOWN_MS,
    });
    expect(afterCooldown).toMatchObject({
      shouldCompress: true,
      reason: 'context_ratio',
    });

    // Different session in same workspace is unaffected by sess-1 cooldown
    expect(
      shouldPrecompressBeforePrAction({
        sessionId: 'sess-2',
        workspaceCwd: '/repo/a',
        contextUsageRatio: 0.85,
        cooldownStore: store,
        nowMs: 1_000_000 + 1_000,
      }),
    ).toMatchObject({ shouldCompress: true });
  });

  it('runs compactSession on trigger, records cooldown, and transitions loading phases', async () => {
    const store = new Map<string, number>();
    const phases: PrActionPrecompressPhase[] = [];
    const compactSession = vi.fn(async () => undefined);

    const first = await runPrActionPrecompress({
      sessionId: 'sess-a',
      workspaceCwd: '/work/repo',
      contextUsageRatio: 0.72,
      cooldownStore: store,
      nowMs: 2_000_000,
      compactSession,
      onPhaseChange: (phase) => phases.push(phase),
    });

    expect(first.status).toBe('compressed');
    expect(compactSession).toHaveBeenCalledTimes(1);
    expect(compactSession.mock.calls[0]![0]).toMatchObject({
      sessionId: 'sess-a',
      workspaceCwd: '/work/repo',
      reason: 'context_ratio',
      contextUsageRatio: 0.72,
    });
    expect(phases).toEqual(['compressing', 'idle']);
    expect(getLastPrActionPrecompressAt('sess-a', '/work/repo', store)).toBe(
      2_000_000,
    );

    // Second call within cooldown skips without calling compactSession again
    const second = await runPrActionPrecompress({
      sessionId: 'sess-a',
      workspaceCwd: '/work/repo',
      contextUsageRatio: 0.72,
      cooldownStore: store,
      nowMs: 2_000_000 + 30_000,
      compactSession,
    });
    expect(second).toMatchObject({ status: 'skipped', reason: 'cooldown' });
    expect(compactSession).toHaveBeenCalledTimes(1);
  });

  it('fails open on unsupported, error, abort, and timeout without recording cooldown', async () => {
    const store = new Map<string, number>();

    // Unsupported (no compactSession callback)
    const unsupported = await runPrActionPrecompress({
      sessionId: 'sess-u',
      contextUsageRatio: 0.8,
      cooldownStore: store,
      nowMs: 3_000_000,
    });
    expect(unsupported).toMatchObject({
      status: 'failed_open',
      reason: 'unsupported',
    });
    expect(
      getLastPrActionPrecompressAt('sess-u', undefined, store),
    ).toBeUndefined();

    // Error thrown by compactSession
    const phases: PrActionPrecompressPhase[] = [];
    const errored = await runPrActionPrecompress({
      sessionId: 'sess-e',
      contextUsageRatio: 0.8,
      cooldownStore: store,
      nowMs: 3_000_000,
      compactSession: async () => {
        throw new Error('409 session_busy');
      },
      onPhaseChange: (phase) => phases.push(phase),
    });
    expect(errored).toMatchObject({
      status: 'failed_open',
      reason: 'error',
      error: '409 session_busy',
    });
    expect(phases).toEqual(['compressing', 'idle']);
    expect(
      getLastPrActionPrecompressAt('sess-e', undefined, store),
    ).toBeUndefined();

    // External abort signal
    const controller = new AbortController();
    const abortPending = runPrActionPrecompress({
      sessionId: 'sess-ab',
      contextUsageRatio: 0.8,
      signal: controller.signal,
      cooldownStore: store,
      compactSession: async () => new Promise(() => {}),
    });
    controller.abort();
    const aborted = await abortPending;
    expect(aborted).toMatchObject({
      status: 'failed_open',
      reason: 'aborted',
    });

    // Timeout aborts internal signal and fails open cleanly
    vi.useFakeTimers();
    let receivedSignal: AbortSignal | undefined;
    const timeoutPending = runPrActionPrecompress({
      sessionId: 'sess-t',
      contextUsageRatio: 0.8,
      timeoutMs: 1_500,
      cooldownStore: store,
      compactSession: async ({ signal }) => {
        receivedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(new Error('aborted by timeout')),
          );
        });
      },
    });
    await vi.advanceTimersByTimeAsync(1_500);
    const timedOut = await timeoutPending;
    expect(receivedSignal?.aborted).toBe(true);
    expect(timedOut).toMatchObject({
      status: 'failed_open',
      reason: 'timeout',
    });
    expect(
      getLastPrActionPrecompressAt('sess-t', undefined, store),
    ).toBeUndefined();
  });

  it('withPrActionPrecompress compresses before dispatching and always runs action on fail-open', async () => {
    const order: string[] = [];
    const results: PrActionPrecompressResult[] = [];
    const store = new Map<string, number>();

    const wrappedSuccess = withPrActionPrecompress(
      async (prompt: string) => {
        order.push(`dispatch:${prompt}`);
        return `ok:${prompt}`;
      },
      {
        precompress: () => ({
          sessionId: 'sess-w',
          contextUsageRatio: 0.5,
          modelSwitchedSinceLastTurn: true,
          cooldownStore: store,
          compactSession: async () => {
            order.push('compress');
          },
        }),
        onPrecompressResult: (res) => results.push(res),
      },
    );

    const out1 = await wrappedSuccess('fix conflict');
    expect(out1).toBe('ok:fix conflict');
    expect(order).toEqual(['compress', 'dispatch:fix conflict']);
    expect(results[0]?.status).toBe('compressed');

    // Failing compactSession still dispatches the PR action
    order.length = 0;
    const wrappedFailOpen = withPrActionPrecompress(
      async (prompt: string) => {
        order.push(`dispatch:${prompt}`);
        return `ok:${prompt}`;
      },
      {
        precompress: {
          sessionId: 'sess-w-fail',
          contextUsageRatio: 0.9,
          cooldownStore: store,
          compactSession: async () => {
            order.push('compress-fail');
            throw new Error('daemon unavailable');
          },
        },
        onPrecompressResult: (res) => results.push(res),
      },
    );

    const out2 = await wrappedFailOpen('fix ci');
    expect(out2).toBe('ok:fix ci');
    expect(order).toEqual(['compress-fail', 'dispatch:fix ci']);
    expect(results[1]).toMatchObject({
      status: 'failed_open',
      reason: 'error',
      error: 'daemon unavailable',
    });
  });

  it('resolveDaemonPrActionCompactSession prefers live /compress prompt and falls back to compactSession', async () => {
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }));
    const wsCompact = vi.fn(async () => ({ status: 'compacted' }));
    const liveFn = resolveDaemonPrActionCompactSession(
      {
        prompt,
        workspaceByCwd: () => ({ compactSession: wsCompact }),
      },
      '/repo/a',
    );
    expect(liveFn).toBeDefined();
    const ac = new AbortController();
    await liveFn!({
      sessionId: 's-1',
      workspaceCwd: '/repo/a',
      signal: ac.signal,
      reason: 'context_ratio',
      contextUsageRatio: 0.8,
    });
    expect(prompt).toHaveBeenCalledWith(
      's-1',
      { prompt: [{ type: 'text', text: '/compress' }] },
      ac.signal,
    );
    expect(wsCompact).not.toHaveBeenCalled();

    const fallbackFn = resolveDaemonPrActionCompactSession(
      { workspaceByCwd: () => ({ compactSession: wsCompact }) },
      '/repo/a',
    );
    await fallbackFn!({
      sessionId: 's-2',
      workspaceCwd: '/repo/a',
      signal: ac.signal,
      reason: 'context_ratio',
      contextUsageRatio: 0.8,
    });
    expect(wsCompact).toHaveBeenCalledWith('s-2', { signal: ac.signal });
  });
});
