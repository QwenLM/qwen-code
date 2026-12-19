/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceEntry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  AutofixCentralDriver,
  resolveStrictWorkspaceRuntime,
} from './autofix-central-driver.js';
import {
  AUTOFIX_PR_AUDIT_REASONING_EFFORTS,
  DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
} from './pr-watch-config.js';
import type { PrWatchState } from './pr-watch-store.js';
import {
  AUTOFIX_PRECOMPRESS_DEFAULT_COOLDOWN_MS,
  AUTOFIX_PRECOMPRESS_DEFAULT_RATIO,
  AUTOFIX_PRECOMPRESS_MAX_RATIO,
  AUTOFIX_PRECOMPRESS_MIN_RATIO,
  clampAutofixPrecompressRatio,
  createAutofixRoundPrecompressor,
  createCentralDriverPrecompressHook,
  maybePreCompressAutofixSession,
  resolveAutofixRoundPrecompressConfig,
  validateAutofixPrSettingValue,
} from './autofix-round-precompress.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('autofix-round-precompress config resolution', () => {
  it('defaults to disabled and 0.65 threshold when omitted or invalid', () => {
    expect(resolveAutofixRoundPrecompressConfig()).toEqual({
      autoCompressBeforeRound: false,
      autoCompressContextRatio: AUTOFIX_PRECOMPRESS_DEFAULT_RATIO,
    });
    expect(resolveAutofixRoundPrecompressConfig('bad')).toEqual({
      autoCompressBeforeRound: false,
      autoCompressContextRatio: AUTOFIX_PRECOMPRESS_DEFAULT_RATIO,
    });
    expect(
      resolveAutofixRoundPrecompressConfig({
        autoCompressBeforeRound: 'true',
        autoCompressContextRatio: Number.NaN,
      }),
    ).toEqual({
      autoCompressBeforeRound: false,
      autoCompressContextRatio: AUTOFIX_PRECOMPRESS_DEFAULT_RATIO,
    });
  });

  it('clamps autoCompressContextRatio into [0.2, 0.95]', () => {
    expect(clampAutofixPrecompressRatio(0.05)).toBe(
      AUTOFIX_PRECOMPRESS_MIN_RATIO,
    );
    expect(clampAutofixPrecompressRatio(1.5)).toBe(
      AUTOFIX_PRECOMPRESS_MAX_RATIO,
    );
    expect(clampAutofixPrecompressRatio(0.72)).toBe(0.72);
    expect(clampAutofixPrecompressRatio(Number.POSITIVE_INFINITY)).toBe(
      AUTOFIX_PRECOMPRESS_DEFAULT_RATIO,
    );
    expect(
      resolveAutofixRoundPrecompressConfig({
        autoCompressBeforeRound: true,
        autoCompressContextRatio: 0.1,
      }),
    ).toEqual({
      autoCompressBeforeRound: true,
      autoCompressContextRatio: AUTOFIX_PRECOMPRESS_MIN_RATIO,
    });
  });
});

describe('createAutofixRoundPrecompressor', () => {
  it('skips when autoCompressBeforeRound is disabled', async () => {
    const compactSession = vi.fn(async () => {});
    const precompressor = createAutofixRoundPrecompressor({ compactSession });

    const res = await precompressor.maybePreCompress({
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.9,
      config: {
        autoCompressBeforeRound: false,
        autoCompressContextRatio: 0.65,
      },
    });

    expect(res).toEqual({
      action: 'skipped',
      reason: 'disabled',
      threshold: 0.65,
    });
    expect(compactSession).not.toHaveBeenCalled();
    expect(precompressor.getStats().skipped.disabled).toBe(1);
  });

  it('skips when session is busy (not idle)', async () => {
    const compactSession = vi.fn(async () => {});
    const precompressor = createAutofixRoundPrecompressor({ compactSession });

    const res = await precompressor.maybePreCompress({
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      isIdle: false,
      contextUsageRatio: 0.9,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
    });

    expect(res).toEqual({
      action: 'skipped',
      reason: 'session_busy',
      threshold: 0.65,
      ratioBefore: 0.9,
    });
    expect(compactSession).not.toHaveBeenCalled();
    expect(precompressor.getStats().skipped.sessionBusy).toBe(1);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['NaN', Number.NaN],
    ['negative', -0.2],
    ['below threshold', 0.64],
  ] as const)(
    'skips safely when contextUsageRatio is %s',
    async (_label, ratio) => {
      const compactSession = vi.fn(async () => {});
      const precompressor = createAutofixRoundPrecompressor({ compactSession });

      const res = await precompressor.maybePreCompress({
        sessionId: 'sess-1',
        workspaceCwd: '/repo',
        isIdle: true,
        contextUsageRatio: ratio,
        config: {
          autoCompressBeforeRound: true,
          autoCompressContextRatio: 0.65,
        },
      });

      expect(res.action).toBe('skipped');
      if (res.action === 'skipped') {
        expect(res.reason).toBe('below_threshold');
      }
      expect(compactSession).not.toHaveBeenCalled();
      expect(precompressor.getStats().skipped.belowThreshold).toBe(1);
    },
  );

  it('triggers compaction at or above threshold, enforces cooldown, and allows after expiry or reset', async () => {
    let clock = 1_000_000;
    const compactSession = vi.fn(async () => {
      clock += 250;
    });
    const precompressor = createAutofixRoundPrecompressor({
      compactSession,
      now: () => clock,
      minCooldownMs: AUTOFIX_PRECOMPRESS_DEFAULT_COOLDOWN_MS,
    });

    const first = await precompressor.maybePreCompress({
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.65,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
    });
    expect(first).toEqual({
      action: 'compressed',
      ratioBefore: 0.65,
      threshold: 0.65,
      durationMs: 250,
    });
    expect(compactSession).toHaveBeenCalledTimes(1);
    expect(compactSession).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ workspaceCwd: '/repo' }),
    );

    clock += 60_000;
    const second = await precompressor.maybePreCompress({
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.85,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
    });
    expect(second).toEqual({
      action: 'skipped',
      reason: 'cooldown',
      threshold: 0.65,
      ratioBefore: 0.85,
      cooldownRemainingMs: AUTOFIX_PRECOMPRESS_DEFAULT_COOLDOWN_MS - 60_000,
    });
    expect(compactSession).toHaveBeenCalledTimes(1);

    // Explicit reset bypasses remaining cooldown immediately.
    expect(precompressor.resetSessionCooldown('sess-1')).toBe(true);
    expect(precompressor.resetSessionCooldown('sess-1')).toBe(false);

    const third = await precompressor.maybePreCompress({
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.85,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
    });
    expect(third.action).toBe('compressed');
    expect(compactSession).toHaveBeenCalledTimes(2);

    // Advancing past minCooldownMs naturally expires cooldown.
    clock += AUTOFIX_PRECOMPRESS_DEFAULT_COOLDOWN_MS;
    const fourth = await precompressor.maybePreCompress({
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.9,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
    });
    expect(fourth.action).toBe('compressed');
    expect(compactSession).toHaveBeenCalledTimes(3);

    expect(precompressor.getStats()).toMatchObject({
      attempts: 3,
      compressed: 3,
      failed: 0,
      timedOut: 0,
      trackedCooldowns: 1,
      inFlightCount: 0,
      skipped: { cooldown: 1 },
    });
  });

  it('fails open on compactSession rejection and still records cooldown', async () => {
    let clock = 50_000;
    const logs: string[] = [];
    const compactSession = vi.fn(async () => {
      throw new Error('bridge unavailable');
    });
    const precompressor = createAutofixRoundPrecompressor({
      compactSession,
      now: () => clock,
      minCooldownMs: 120_000,
      log: (msg) => logs.push(msg),
    });

    const first = await precompressor.maybePreCompress({
      sessionId: 'sess-err',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.8,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
    });
    expect(first).toEqual({
      action: 'failed',
      reason: 'error',
      ratioBefore: 0.8,
      threshold: 0.65,
      durationMs: 0,
      error: 'bridge unavailable',
    });
    expect(logs[0]).toContain('bridge unavailable');

    clock += 10_000;
    const second = await precompressor.maybePreCompress({
      sessionId: 'sess-err',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.85,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
    });
    expect(second.action).toBe('skipped');
    if (second.action === 'skipped') {
      expect(second.reason).toBe('cooldown');
    }
    expect(compactSession).toHaveBeenCalledTimes(1);
    expect(precompressor.getStats()).toMatchObject({
      attempts: 1,
      compressed: 0,
      failed: 1,
      timedOut: 0,
    });
  });

  it('fails open on timeout, aborts compactSession signal, records cooldown, and does not leak unhandled rejections', async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    let rejectLate: ((err: Error) => void) | undefined;

    const compactSession = vi.fn(
      (_sessionId: string, ctx: { signal: AbortSignal }) => {
        observedSignal = ctx.signal;
        return new Promise<void>((_resolve, reject) => {
          rejectLate = reject;
        });
      },
    );
    const precompressor = createAutofixRoundPrecompressor({
      compactSession,
      timeoutMs: 5_000,
      minCooldownMs: 60_000,
    });

    const promise = precompressor.maybePreCompress({
      sessionId: 'sess-timeout',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.75,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
    });

    await vi.advanceTimersByTimeAsync(5_000);
    const result = await promise;

    expect(result.action).toBe('failed');
    if (result.action === 'failed') {
      expect(result.reason).toBe('timeout');
      expect(result.ratioBefore).toBe(0.75);
    }
    expect(observedSignal?.aborted).toBe(true);
    expect(precompressor.getStats()).toMatchObject({
      attempts: 1,
      failed: 1,
      timedOut: 1,
      trackedCooldowns: 1,
      inFlightCount: 0,
    });

    // Late rejection after timeout must not cause an unhandledRejection.
    rejectLate?.(new Error('late failure after timeout'));
    await Promise.resolve();
  });

  it('supports external AbortSignal both before start and mid-flight', async () => {
    const compactSession = vi.fn(
      (_id: string, ctx: { signal: AbortSignal }) =>
        new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () =>
            reject(new Error('cancelled')),
          );
        }),
    );
    const precompressor = createAutofixRoundPrecompressor({
      compactSession,
      minCooldownMs: 60_000,
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const skipped = await precompressor.maybePreCompress({
      sessionId: 'sess-abort',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.9,
      config: { autoCompressBeforeRound: true },
      signal: preAborted.signal,
    });
    expect(skipped).toMatchObject({ action: 'skipped', reason: 'aborted' });
    expect(compactSession).not.toHaveBeenCalled();

    const midController = new AbortController();
    const inflight = precompressor.maybePreCompress({
      sessionId: 'sess-abort',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.9,
      config: { autoCompressBeforeRound: true },
      signal: midController.signal,
    });
    await Promise.resolve();
    midController.abort();
    const failed = await inflight;
    expect(failed).toMatchObject({ action: 'failed', reason: 'aborted' });
  });

  it('prevents overlapping compactions for the same session via in_flight skip', async () => {
    let release!: () => void;
    const compactSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const precompressor = createAutofixRoundPrecompressor({ compactSession });

    const firstPromise = precompressor.maybePreCompress({
      sessionId: 'sess-dup',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.8,
      config: { autoCompressBeforeRound: true },
    });
    await Promise.resolve();

    const second = await precompressor.maybePreCompress({
      sessionId: 'sess-dup',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.8,
      config: { autoCompressBeforeRound: true },
    });
    expect(second).toMatchObject({ action: 'skipped', reason: 'in_flight' });
    expect(compactSession).toHaveBeenCalledTimes(1);

    release();
    expect((await firstPromise).action).toBe('compressed');
  });

  it('bounds tracked cooldown entries and evicts oldest sessions', async () => {
    let clock = 10_000;
    const compactSession = vi.fn(async () => {
      clock += 100;
    });
    const precompressor = createAutofixRoundPrecompressor({
      compactSession,
      now: () => clock,
      minCooldownMs: 300_000,
      maxTrackedSessions: 2,
    });

    for (const sessionId of ['s-1', 's-2', 's-3']) {
      await precompressor.maybePreCompress({
        sessionId,
        workspaceCwd: '/repo',
        isIdle: true,
        contextUsageRatio: 0.9,
        config: { autoCompressBeforeRound: true },
      });
    }

    expect(precompressor.getStats().trackedCooldowns).toBe(2);

    // s-1 was evicted, so it can compact again; s-2 and s-3 remain in cooldown.
    const s2Again = await precompressor.maybePreCompress({
      sessionId: 's-2',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.9,
      config: { autoCompressBeforeRound: true },
    });
    expect(s2Again).toMatchObject({ action: 'skipped', reason: 'cooldown' });

    const s1Again = await precompressor.maybePreCompress({
      sessionId: 's-1',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.9,
      config: { autoCompressBeforeRound: true },
    });
    expect(s1Again.action).toBe('compressed');
    expect(precompressor.getStats().trackedCooldowns).toBe(2);
  });

  it('hot-reads dynamic operator config via deps.getConfig and supports standalone maybePreCompressAutofixSession', async () => {
    let enabled = false;
    const compactSession = vi.fn(async () => {});
    const precompressor = createAutofixRoundPrecompressor({
      compactSession,
      getConfig: () => ({
        autoCompressBeforeRound: enabled,
        autoCompressContextRatio: 0.7,
      }),
    });

    const first = await precompressor.maybePreCompress({
      sessionId: 'sess-hot',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.75,
    });
    expect(first).toMatchObject({ action: 'skipped', reason: 'disabled' });

    enabled = true;
    const second = await precompressor.maybePreCompress({
      sessionId: 'sess-hot',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.75,
    });
    expect(second).toMatchObject({
      action: 'compressed',
      ratioBefore: 0.75,
      threshold: 0.7,
    });

    const sharedCooldown = new Map<string, number>();
    const standalone1 = await maybePreCompressAutofixSession({
      sessionId: 'sess-standalone',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.8,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
      compactSession,
      cooldownMap: sharedCooldown,
      now: () => 50_000,
    });
    expect(standalone1.action).toBe('compressed');

    const standalone2 = await maybePreCompressAutofixSession({
      sessionId: 'sess-standalone',
      workspaceCwd: '/repo',
      isIdle: true,
      contextUsageRatio: 0.8,
      config: { autoCompressBeforeRound: true, autoCompressContextRatio: 0.65 },
      compactSession,
      cooldownMap: sharedCooldown,
      now: () => 60_000,
    });
    expect(standalone2).toMatchObject({
      action: 'skipped',
      reason: 'cooldown',
    });
  });
});

describe('validateAutofixPrSettingValue', () => {
  it('accepts valid serve.autofixPr and autofixPr payloads and rejects invalid bounds or control chars', () => {
    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        centralDriver: true,
        maxConcurrentRounds: 4,
        onMerged: 'safe_closeout',
        deleteMergedBranch: true,
        repair: {
          modelServiceId: 'deepseek-v4.1-flash(idealab)',
          fallbackModelServiceIds: ['model-a(p1)', 'model-b(p2)'],
          escalationModelServiceId: 'claude-sonnet(anthropic)',
          escalateAfterConsecutiveFailures: 2,
        },
        audit: {
          enabled: true,
          modelServiceId: 'claude-opus(anthropic)',
          fallbackModelServiceIds: ['gpt-5(openai)'],
          reasoningEffort: 'high',
          adversarial: true,
        },
      }),
    ).toBeUndefined();

    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        maxConcurrentRounds: 17,
      }),
    ).toContain('between 1 and 16');

    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        repair: {
          fallbackModelServiceIds: Array.from(
            { length: 9 },
            (_, i) => `m${i}(p)`,
          ),
        },
      }),
    ).toContain('at most 8');

    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        repair: { modelServiceId: 'bad\nmodel' },
      }),
    ).toContain('control characters');

    expect(
      validateAutofixPrSettingValue('autofixPr', {
        defaultInstructions: 'line 1\nline 2',
        auditOnStart: true,
        maxPushes: 25,
        autoCompressBeforeRound: true,
        autoCompressContextRatio: 0.7,
      }),
    ).toBeUndefined();

    expect(
      validateAutofixPrSettingValue('autofixPr', {
        defaultInstructions: 'bad\u0007bell',
      }),
    ).toContain('control characters');

    expect(
      validateAutofixPrSettingValue('autofixPr', {
        autoCompressContextRatio: 0.99,
      }),
    ).toContain('between 0.2 and 0.95');

    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        repair: { cooldownMs: 120_000 },
        audit: { reasoningEffort: 'max', auditTimeoutMs: 3_600_000 },
      }),
    ).toBeUndefined();

    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        repair: { cooldownMs: 1_000 },
      }),
    ).toContain('between 5000 and 3600000');

    for (const effort of AUTOFIX_PR_AUDIT_REASONING_EFFORTS) {
      expect(
        validateAutofixPrSettingValue('serve.autofixPr', {
          audit: { reasoningEffort: effort },
        }),
      ).toBeUndefined();
    }

    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        audit: { openEndedCleanRounds: 0 },
      }),
    ).toContain('between 1 and 5');

    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        audit: { auditTimeoutMs: 30_000 },
      }),
    ).toContain('between 60000 and 3600000');

    expect(
      validateAutofixPrSettingValue('serve.autofixPr', {
        repair: { modelServiceId: `${' '.repeat(300)}m(p)` },
      }),
    ).toContain('256-character limit');

    expect(
      validateAutofixPrSettingValue('autofixPr', {
        trustedBotReportMarkers: [`${' '.repeat(250)}<!-- ok -->`],
      }),
    ).toContain('4..200 characters');
  });
});

describe('createCentralDriverPrecompressHook', () => {
  it('skips when disabled or busy and triggers /compress when idle above threshold', async () => {
    const admitted: string[] = [];
    let enabled = false;
    let busy = false;
    let totalTokens = 160_000;

    const hook = createCentralDriverPrecompressHook({
      readUserAutofixPrConfig: () => ({
        autoCompressBeforeRound: enabled,
        autoCompressContextRatio: 0.65,
      }),
      admitCompressPrompt: async ({ sessionId, prKey }) => {
        admitted.push(`${prKey}:${sessionId}`);
      },
    });

    const runtime = {
      bridge: {
        getSessionSummary: () => ({
          hasActivePrompt: busy,
          pendingPromptCount: 0,
        }),
        getSessionContextUsageStatus: async () => ({
          usage: { totalTokens, contextWindowSize: 200_000 },
        }),
      },
    };

    expect(
      await hook({
        runtime,
        sessionId: 'sess-1',
        workspaceCwd: '/ws',
        prKey: 'github.com/org/repo#1',
      }),
    ).toMatchObject({ action: 'skipped', reason: 'disabled' });

    enabled = true;
    busy = true;
    expect(
      await hook({
        runtime,
        sessionId: 'sess-1',
        workspaceCwd: '/ws',
        prKey: 'github.com/org/repo#1',
      }),
    ).toMatchObject({ action: 'skipped', reason: 'session_busy' });

    busy = false;
    const compressed = await hook({
      runtime,
      sessionId: 'sess-1',
      workspaceCwd: '/ws',
      prKey: 'github.com/org/repo#1',
    });
    expect(compressed).toMatchObject({
      action: 'compressed',
      ratioBefore: 0.8,
    });
    expect(admitted).toEqual(['github.com/org/repo#1:sess-1']);

    totalTokens = 190_000;
    expect(
      await hook({
        runtime,
        sessionId: 'sess-1',
        workspaceCwd: '/ws',
        prKey: 'github.com/org/repo#1',
      }),
    ).toMatchObject({ action: 'skipped', reason: 'cooldown' });
  });

  it('does not clobber in-flight session context when a second overlapping call arrives', async () => {
    let releaseFirst!: () => void;
    const admittedPrKeys: string[] = [];
    const hook = createCentralDriverPrecompressHook({
      readUserAutofixPrConfig: () => ({
        autoCompressBeforeRound: true,
        autoCompressContextRatio: 0.65,
      }),
      admitCompressPrompt: async ({ prKey }) => {
        admittedPrKeys.push(prKey);
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      },
    });
    const runtime = {
      bridge: {
        getSessionSummary: () => ({
          hasActivePrompt: false,
          pendingPromptCount: 0,
        }),
        getSessionContextUsageStatus: async () => ({
          usage: { totalTokens: 160_000, contextWindowSize: 200_000 },
        }),
      },
    };

    const first = hook({
      runtime,
      sessionId: 'sess-race',
      workspaceCwd: '/ws',
      prKey: 'github.com/org/repo#10',
    });
    await Promise.resolve();
    await Promise.resolve();

    const overlapping = await hook({
      runtime,
      sessionId: 'sess-race',
      workspaceCwd: '/ws',
      prKey: 'github.com/org/repo#11',
    });
    expect(overlapping).toMatchObject({
      action: 'skipped',
      reason: 'in_flight',
    });

    releaseFirst();
    expect(await first).toMatchObject({ action: 'compressed' });
    expect(admittedPrKeys).toEqual(['github.com/org/repo#10']);
  });

  it('keeps the first caller context when two calls overlap without yielding', async () => {
    let releaseFirst: (() => void) | undefined;
    const admittedPrKeys: string[] = [];
    const hook = createCentralDriverPrecompressHook({
      readUserAutofixPrConfig: () => ({
        autoCompressBeforeRound: true,
        autoCompressContextRatio: 0.65,
      }),
      admitCompressPrompt: async ({ prKey }) => {
        admittedPrKeys.push(prKey);
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      },
    });
    const runtime = {
      bridge: {
        getSessionSummary: () => ({
          hasActivePrompt: false,
          pendingPromptCount: 0,
        }),
        getSessionContextUsageStatus: async () => ({
          usage: { totalTokens: 160_000, contextWindowSize: 200_000 },
        }),
      },
    };

    // No await between the two calls: both are in flight before either
    // registers its context, so the later caller must not adopt or replace it.
    const first = hook({
      runtime,
      sessionId: 'sess-immediate',
      workspaceCwd: '/ws',
      prKey: 'github.com/org/repo#A',
    });
    const second = hook({
      runtime,
      sessionId: 'sess-immediate',
      workspaceCwd: '/ws',
      prKey: 'github.com/org/repo#B',
    });

    for (let i = 0; i < 100 && releaseFirst === undefined; i++) {
      await Promise.resolve();
    }
    expect(releaseFirst).toBeTypeOf('function');
    releaseFirst!();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect([firstResult.action, secondResult.action].sort()).toEqual([
      'compressed',
      'skipped',
    ]);
    expect(admittedPrKeys).toEqual(['github.com/org/repo#A']);
  });

  it('fails open as session_busy when bridge.getSessionSummary throws synchronously', async () => {
    const admitCompressPrompt = vi.fn(async () => {});
    const hook = createCentralDriverPrecompressHook({
      readUserAutofixPrConfig: () => ({
        autoCompressBeforeRound: true,
        autoCompressContextRatio: 0.65,
      }),
      admitCompressPrompt,
    });
    const res = await hook({
      runtime: {
        bridge: {
          getSessionSummary: () => {
            throw new Error('session not found');
          },
        },
      },
      sessionId: 'sess-missing',
      workspaceCwd: '/ws',
      prKey: 'github.com/org/repo#12',
    });
    expect(res).toEqual({ action: 'skipped', reason: 'session_busy' });
    expect(admitCompressPrompt).not.toHaveBeenCalled();
  });
});

describe('AutofixCentralDriver preCompressSession call site', () => {
  function makeDriverHarness(options: {
    preCompressSession: (input: {
      runtime: WorkspaceRuntime;
      sessionId: string;
      workspaceCwd: string;
      prKey: string;
    }) => Promise<unknown>;
    deliverPrompt?: () => Promise<{ deduplicated: boolean }>;
  }) {
    const guard = createWorkspaceGenerationGuard();
    const runtime = {
      workspaceId: 'ws-trusted',
      workspaceCwd: '/ws/trusted',
      sessionRuntimeBaseDir: '/ws/trusted/.qwen-runtime',
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
      bridge: { markSessionCatalogChanged: vi.fn() },
      generationGuard: guard,
    } as unknown as WorkspaceRuntime;

    const entry: WorkspaceEntry = {
      workspaceId: 'ws-trusted',
      workspaceCwd: '/ws/trusted',
      primary: true,
      removable: false,
      internal: false,
      registrationIds: [],
      lastGenerationId: 1,
      state: 'active',
      current: {
        generationId: 1,
        policyRevision: 'rev-1',
        runtime,
        guard,
      },
      configuredRevision: 'rev-1',
      appliedRevision: 'rev-1',
    };
    const registry = {
      primary: runtime,
      getEntryByWorkspaceCwd: (cwd: string) =>
        cwd === '/ws/trusted' ? entry : undefined,
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;

    const deliverPrompt = vi.fn(
      options.deliverPrompt ?? (async () => ({ deduplicated: false })),
    );
    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        audit: DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
        configured: true,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      wakeDormant: false,
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      preCompressSession: options.preCompressSession,
      deliverPrompt,
    });

    const state: PrWatchState = {
      pr: {
        host: 'github.com',
        repo: 'org/repo',
        number: 99,
      },
      observedAt: '2026-12-19T00:00:00.000Z',
      state: 'open',
      headSha: 'sha-99',
      headRefName: 'feat/pr-99',
      baseRefName: 'main',
      checks: 'failing',
    };

    const recipient = {
      sessionId: 'sess-99',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/99',
    };
    const pending = [
      {
        type: 'ci_failure' as const,
        key: 'ci:sha-99',
        summary: 'unit test failed',
        detectedAt: '2026-12-19T00:00:00.000Z',
        headSha: 'sha-99',
      },
    ];

    return { driver, guard, deliverPrompt, state, recipient, pending };
  }

  it('invokes preCompressSession before deliverPrompt and fails open on rejection', async () => {
    const order: string[] = [];
    const h1 = makeDriverHarness({
      preCompressSession: async () => {
        order.push('precompress');
      },
      deliverPrompt: async () => {
        order.push('deliver');
        return { deduplicated: false };
      },
    });
    const out1 = await h1.driver.handlePrWatchState({
      state: h1.state,
      recipient: h1.recipient,
      pending: h1.pending,
    });
    expect(out1.deferredPendingKeys.has('ci:sha-99')).toBe(true);
    await vi.waitFor(() => expect(order).toEqual(['precompress', 'deliver']));
    const afterDelivered = await h1.driver.handlePrWatchState({
      state: h1.state,
      recipient: h1.recipient,
      pending: h1.pending,
    });
    expect(afterDelivered.handledPendingKeys.has('ci:sha-99')).toBe(true);
    h1.driver.dispose();

    const h2 = makeDriverHarness({
      preCompressSession: async () => {
        throw new Error('precompress crashed');
      },
    });
    const out2 = await h2.driver.handlePrWatchState({
      state: h2.state,
      recipient: h2.recipient,
      pending: h2.pending,
    });
    expect(out2.deferredPendingKeys.has('ci:sha-99')).toBe(true);
    await vi.waitFor(() => expect(h2.deliverPrompt).toHaveBeenCalledTimes(1));
    h2.driver.dispose();
  });

  it('re-asserts runtime generationGuard after preCompressSession before calling deliverPrompt', async () => {
    let precompressCalled = false;
    const closeRef = { close: () => {} };
    const h = makeDriverHarness({
      preCompressSession: async () => {
        precompressCalled = true;
        closeRef.close();
      },
    });
    closeRef.close = () => h.guard.close();

    const out = await h.driver.handlePrWatchState({
      state: h.state,
      recipient: h.recipient,
      pending: h.pending,
    });
    expect(out.deferredPendingKeys.has('ci:sha-99')).toBe(true);
    await vi.waitFor(() => expect(precompressCalled).toBe(true));
    // Give the post-preCompressSession microtask a chance to settle; closed
    // generation guard must abort before deliverPrompt is ever called.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.deliverPrompt).not.toHaveBeenCalled();
    h.driver.dispose();
  });
});
