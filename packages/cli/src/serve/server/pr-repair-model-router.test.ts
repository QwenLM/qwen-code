/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SessionBusyError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceEntry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { AutofixCentralDriver } from './autofix-central-driver.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import type { AuditAvailableModelsSnapshot } from './autofix-audit-model-router.js';
import {
  applySessionModelTransient,
  classifyRepairModelFailure,
  isRepairFailoverEligible,
  PrRepairModelRouter,
  type RepairModelRouterEvent,
} from './pr-repair-model-router.js';
import {
  DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
  resolveAutofixPrConfig,
  resolvePrWatchSubscription,
  resolveSessionPrWatchConfig,
  type AutofixPrRepairConfig,
} from './pr-watch-config.js';
import { createPrWatchDeps } from './pr-watch-deps.js';
import { SessionArchiveCoordinator } from './session-archive.js';

function makeRepairConfig(
  overrides: Partial<AutofixPrRepairConfig> = {},
): AutofixPrRepairConfig {
  return {
    ...DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
    ...overrides,
  };
}

function makeAvailableSnapshot(
  modelIds: readonly string[],
): AuditAvailableModelsSnapshot {
  return {
    models: modelIds.map((modelServiceId) => {
      const match = /^(.+)\(([^)]+)\)$/.exec(modelServiceId);
      return {
        modelServiceId,
        modelId: match ? match[1]! : modelServiceId,
        provider: match ? match[2]! : 'openai',
      };
    }),
  };
}

function makeStatusError(
  message: string,
  extras: Record<string, unknown> = {},
): Error {
  return Object.assign(new Error(message), extras);
}

describe('classifyRepairModelFailure', () => {
  it('classifies 403, 429, 5xx, overload, and unregistered errors as failover-eligible', () => {
    expect(
      classifyRepairModelFailure(makeStatusError('Forbidden', { status: 403 })),
    ).toBe('quota_exhausted');
    expect(
      classifyRepairModelFailure(
        makeStatusError('Quota exceeded', { code: 'insufficient_quota' }),
      ),
    ).toBe('quota_exhausted');
    expect(
      classifyRepairModelFailure(
        makeStatusError('Too many requests', { status: 429 }),
      ),
    ).toBe('rate_limited');
    expect(
      classifyRepairModelFailure(makeStatusError('Concurrency limit reached')),
    ).toBe('rate_limited');
    expect(
      classifyRepairModelFailure(
        makeStatusError('Upstream failed', { status: 503 }),
      ),
    ).toBe('transient_server_error');
    expect(
      classifyRepairModelFailure(
        makeStatusError('Overloaded', { status: 529 }),
      ),
    ).toBe('transient_server_error');
    expect(
      classifyRepairModelFailure(
        makeStatusError('Nested failure', {
          cause: makeStatusError('Gateway failed', { statusCode: 502 }),
        }),
      ),
    ).toBe('transient_server_error');
    expect(
      classifyRepairModelFailure(new Error('HTTP 504 Gateway Timeout')),
    ).toBe('transient_server_error');
    expect(
      classifyRepairModelFailure(
        makeStatusError('Model missing', { code: 'model_not_found' }),
      ),
    ).toBe('model_not_registered');

    expect(isRepairFailoverEligible('quota_exhausted')).toBe(true);
    expect(isRepairFailoverEligible('rate_limited')).toBe(true);
    expect(isRepairFailoverEligible('transient_server_error')).toBe(true);
    expect(isRepairFailoverEligible('model_not_registered')).toBe(true);
  });

  it('keeps aborts, session errors, and unrelated errors non-failover', () => {
    const abortErr = new Error('cancelled');
    abortErr.name = 'AbortError';
    expect(classifyRepairModelFailure(abortErr)).toBe('aborted');
    expect(isRepairFailoverEligible('aborted')).toBe(false);

    expect(classifyRepairModelFailure(new SessionNotFoundError('sess-1'))).toBe(
      'non_retryable',
    );
    expect(
      classifyRepairModelFailure(new SessionBusyError('sess-1', 'busy')),
    ).toBe('non_retryable');
    expect(
      classifyRepairModelFailure(new Error('Input exceeds limit 500 chars')),
    ).toBe('non_retryable');
    expect(isRepairFailoverEligible('non_retryable')).toBe(false);
  });
});

describe('PrRepairModelRouter', () => {
  it('returns unconfigured no-op without calling listAvailableModels or setSessionModel', async () => {
    const router = new PrRepairModelRouter(DEFAULT_AUTOFIX_PR_REPAIR_CONFIG);
    const listAvailableModels = vi.fn();
    const setSessionModel = vi.fn();

    const result = await router.selectAndApplySessionModel({
      runtime: { workspaceId: 'ws-1' },
      sessionId: 'sess-1',
      prKey: 'github.com/org/repo#1',
      listAvailableModels,
      setSessionModel,
    });

    expect(result).toEqual({
      applied: false,
      reason: 'unconfigured',
      attempts: [],
    });
    expect(listAvailableModels).not.toHaveBeenCalled();
    expect(setSessionModel).not.toHaveBeenCalled();
  });

  it('fails over across channels on 429, 403, and 5xx and cools down failing channels', async () => {
    let clock = 10_000;
    const router = new PrRepairModelRouter(
      makeRepairConfig({
        modelServiceId: 'deepseek-flash(ch-a)',
        fallbackModelServiceIds: [
          'deepseek-flash(ch-b)',
          'deepseek-flash(ch-c)',
          'deepseek-flash(ch-d)',
        ],
        cooldownMs: 60_000,
      }),
      { now: () => clock },
    );

    const calls: string[] = [];
    const events: RepairModelRouterEvent[] = [];
    const setSessionModel = vi.fn(
      async (_rt: unknown, _sid: string, modelId: string) => {
        calls.push(modelId);
        if (modelId === 'deepseek-flash(ch-a)') {
          throw makeStatusError('429 rate limit exceeded', { status: 429 });
        }
        if (modelId === 'deepseek-flash(ch-b)') {
          throw makeStatusError('403 quota exhausted', { status: 403 });
        }
        if (modelId === 'deepseek-flash(ch-c)') {
          throw makeStatusError('503 Service Unavailable', { status: 503 });
        }
      },
    );

    const first = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 'sess-1',
      prKey: 'github.com/org/repo#10',
      setSessionModel,
      onEvent: (event) => events.push(event),
    });

    expect(first).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-d)',
      role: 'fallback',
      escalated: false,
      usedFallback: true,
      cooldownBypassed: false,
    });
    expect(calls).toEqual([
      'deepseek-flash(ch-a)',
      'deepseek-flash(ch-b)',
      'deepseek-flash(ch-c)',
      'deepseek-flash(ch-d)',
    ]);
    expect(events.filter((e) => e.type === 'channel_cooldown')).toHaveLength(3);
    expect(router.isChannelInCooldown('deepseek-flash(ch-a)')).toBe(true);
    expect(router.isChannelInCooldown('deepseek-flash(ch-b)')).toBe(true);
    expect(router.isChannelInCooldown('deepseek-flash(ch-c)')).toBe(true);
    expect(router.isChannelInCooldown('deepseek-flash(ch-d)')).toBe(false);

    // Subsequent call within cooldown skips A, B, C and directly picks D.
    calls.length = 0;
    clock += 10_000;
    const second = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 'sess-2',
      setSessionModel,
    });
    expect(second).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-d)',
      cooldownBypassed: false,
    });
    expect(calls).toEqual(['deepseek-flash(ch-d)']);

    // After cooldown expires, primary ch-a is attempted first again.
    calls.length = 0;
    clock += 60_000;
    const third = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 'sess-3',
      setSessionModel: async (_rt, _sid, modelId) => {
        calls.push(modelId);
      },
    });
    expect(third).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-a)',
      role: 'primary',
      usedFallback: false,
      cooldownBypassed: false,
    });
    expect(calls).toEqual(['deepseek-flash(ch-a)']);
  });

  it('falls back fail-open in earliest-expiry order when every channel is in cooldown', async () => {
    let clock = 1_000;
    const router = new PrRepairModelRouter(
      makeRepairConfig({
        modelServiceId: 'deepseek-flash(ch-a)',
        fallbackModelServiceIds: ['deepseek-flash(ch-b)'],
        cooldownMs: 30_000,
      }),
      { now: () => clock },
    );

    // Cool down ch-b first (expires 31_000), then ch-a later (expires 41_000).
    router.markChannelCooldown('deepseek-flash(ch-b)');
    clock = 11_000;
    router.markChannelCooldown('deepseek-flash(ch-a)');

    clock = 15_000;
    const tried: string[] = [];
    const recovered = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 'sess-1',
      setSessionModel: async (_rt, _sid, modelId) => {
        tried.push(modelId);
      },
    });

    expect(tried).toEqual(['deepseek-flash(ch-b)']);
    expect(recovered).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-b)',
      cooldownBypassed: true,
    });
    // Successful fail-open clears cooldown on the recovered channel.
    expect(router.isChannelInCooldown('deepseek-flash(ch-b)')).toBe(false);
    expect(router.isChannelInCooldown('deepseek-flash(ch-a)')).toBe(true);
  });

  it('stops failover immediately on non-retryable or aborted errors without cooling down channel', async () => {
    const router = new PrRepairModelRouter(
      makeRepairConfig({
        modelServiceId: 'deepseek-flash(ch-a)',
        fallbackModelServiceIds: ['deepseek-flash(ch-b)'],
      }),
    );

    const tried: string[] = [];
    const result = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 'sess-1',
      setSessionModel: async (_rt, _sid, modelId) => {
        tried.push(modelId);
        throw new SessionNotFoundError('sess-1');
      },
    });

    expect(result).toMatchObject({
      applied: false,
      reason: 'non_retryable',
    });
    expect(tried).toEqual(['deepseek-flash(ch-a)']);
    expect(router.isChannelInCooldown('deepseek-flash(ch-a)')).toBe(false);
  });

  it('escalates to escalationModelServiceId at failure threshold, falls back to pool on escalation 429, and resets on success', async () => {
    const router = new PrRepairModelRouter(
      makeRepairConfig({
        modelServiceId: 'deepseek-flash(ch-a)',
        fallbackModelServiceIds: ['deepseek-flash(ch-b)'],
        escalationModelServiceId: 'claude-sonnet-4(anthropic)',
        escalateAfterConsecutiveFailures: 2,
        cooldownMs: 60_000,
      }),
    );
    const prA = 'github.com/org/repo#101';
    const prB = 'github.com/org/repo#102';

    // 1 failure (< threshold 2) keeps primary.
    expect(router.recordPrOutcome(prA, 'failed')).toBe(1);
    expect(router.isEscalated(prA)).toBe(false);
    const beforeThreshold = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 's1',
      prKey: prA,
      setSessionModel: async () => {},
    });
    expect(beforeThreshold).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-a)',
      role: 'primary',
      escalated: false,
    });

    // 2nd failure hits threshold -> escalates prA, leaves prB unaffected.
    expect(router.recordPrOutcome(prA, 'failed')).toBe(2);
    expect(router.isEscalated(prA)).toBe(true);
    expect(router.isEscalated(prB)).toBe(false);

    const events: RepairModelRouterEvent[] = [];
    const escalated = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 's1',
      prKey: prA,
      setSessionModel: async () => {},
      onEvent: (e) => events.push(e),
    });
    expect(escalated).toMatchObject({
      applied: true,
      modelServiceId: 'claude-sonnet-4(anthropic)',
      role: 'escalation',
      escalated: true,
      usedFallback: false,
    });
    expect(events.some((e) => e.type === 'pr_escalated')).toBe(true);

    // If escalation hits 429, degrades gracefully back to original repair pool.
    const fallbackCalls: string[] = [];
    const degraded = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 's1',
      prKey: prA,
      setSessionModel: async (_rt, _sid, modelId) => {
        fallbackCalls.push(modelId);
        if (modelId === 'claude-sonnet-4(anthropic)') {
          throw makeStatusError('429 rate limited', { status: 429 });
        }
      },
    });
    expect(fallbackCalls).toEqual([
      'claude-sonnet-4(anthropic)',
      'deepseek-flash(ch-a)',
    ]);
    expect(degraded).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-a)',
      role: 'primary',
      escalated: false,
      usedFallback: true,
    });

    // Recording success resets failure streak back to 0.
    expect(router.recordPrOutcome(prA, 'succeeded')).toBe(0);
    expect(router.isEscalated(prA)).toBe(false);
    const afterReset = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 's1',
      prKey: prA,
      setSessionModel: async () => {},
    });
    expect(afterReset).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-a)',
      role: 'primary',
      escalated: false,
    });
  });

  it('handles explicitModelServiceId without silent fallback and skips unregistered candidates in pool', async () => {
    const router = new PrRepairModelRouter(
      makeRepairConfig({
        modelServiceId: 'missing-model(openai)',
        fallbackModelServiceIds: ['deepseek-flash(ch-b)'],
      }),
    );
    const snapshot = makeAvailableSnapshot(['deepseek-flash(ch-b)']);

    // Pool skips unregistered primary via discovery and picks fallback.
    const poolResult = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 's1',
      listAvailableModels: async () => snapshot,
      setSessionModel: async () => {},
    });
    expect(poolResult).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-b)',
      role: 'fallback',
    });

    // Explicit override with unregistered model fails explicitly (no fallback).
    const setSpy = vi.fn(async () => {});
    const unregisteredExplicit = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 's1',
      explicitModelServiceId: 'unknown(openai)',
      listAvailableModels: async () => snapshot,
      setSessionModel: setSpy,
    });
    expect(unregisteredExplicit).toMatchObject({
      applied: false,
      reason: 'model_not_registered',
    });
    expect(setSpy).not.toHaveBeenCalled();

    // Explicit override rejecting control chars.
    const invalidExplicit = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 's1',
      explicitModelServiceId: 'bad\nmodel(openai)',
      setSessionModel: setSpy,
    });
    expect(invalidExplicit).toMatchObject({
      applied: false,
      reason: 'invalid_model_service_id',
    });

    // Explicit override with registered model succeeds directly.
    const okExplicit = await router.selectAndApplySessionModel({
      runtime: {},
      sessionId: 's1',
      explicitModelServiceId: 'DEEPSEEK-FLASH(CH-B)',
      listAvailableModels: async () => snapshot,
      setSessionModel: setSpy,
    });
    expect(okExplicit).toMatchObject({
      applied: true,
      modelServiceId: 'deepseek-flash(ch-b)',
      role: 'explicit',
    });
    expect(setSpy).toHaveBeenCalledWith({}, 's1', 'deepseek-flash(ch-b)');
  });

  it('enforces bounded cooldown and PR failure maps', () => {
    const router = new PrRepairModelRouter(
      makeRepairConfig({ cooldownMs: 60_000 }),
      { maxCooldownEntries: 2, maxTrackedPrs: 2 },
    );
    router.markChannelCooldown('m1');
    router.markChannelCooldown('m2');
    router.markChannelCooldown('m3');
    expect(router.isChannelInCooldown('m1')).toBe(false);
    expect(router.isChannelInCooldown('m2')).toBe(true);
    expect(router.isChannelInCooldown('m3')).toBe(true);

    router.recordPrOutcome('github.com/o/r#1', 'failed');
    router.recordPrOutcome('github.com/o/r#2', 'failed');
    router.recordPrOutcome('github.com/o/r#3', 'failed');
    expect(router.getConsecutiveFailures('github.com/o/r#1')).toBe(0);
    expect(router.getConsecutiveFailures('github.com/o/r#2')).toBe(1);
    expect(router.getConsecutiveFailures('github.com/o/r#3')).toBe(1);
  });

  it('applySessionModelTransient sets persistDefault: false to avoid polluting workspace default model', async () => {
    const setSessionModel = vi.fn(async () => ({}));
    const runtime = {
      bridge: { setSessionModel },
    } as unknown as WorkspaceRuntime;

    await applySessionModelTransient(
      runtime,
      'sess-99',
      'deepseek-flash(ch-a)',
      { clientId: 'client-1' },
    );

    expect(setSessionModel).toHaveBeenCalledWith(
      'sess-99',
      {
        sessionId: 'sess-99',
        modelId: 'deepseek-flash(ch-a)',
        _meta: {
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
        },
      },
      { clientId: 'client-1' },
    );
  });
});

describe('AutofixCentralDriver & createPrWatchDeps repair model integration', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTmpDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'repair-model-driver-'));
    dirs.push(dir);
    return dir;
  }

  function makeTestRuntime(
    workspaceCwd: string,
    overrides: {
      setSessionModel?: ReturnType<typeof vi.fn>;
      sendPrompt?: ReturnType<typeof vi.fn>;
    } = {},
  ): WorkspaceRuntime {
    const guard = createWorkspaceGenerationGuard();
    return {
      workspaceId: 'ws-1',
      workspaceCwd,
      sessionRuntimeBaseDir: path.join(workspaceCwd, '.qwen-runtime'),
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
      bridge: {
        markSessionCatalogChanged: vi.fn(),
        listWorkspaceSessions: vi.fn(() => [
          {
            sessionId: 'sess-1',
            workspaceCwd,
            hasActivePrompt: false,
            pendingPromptCount: 0,
          },
        ]),
        getSessionSummary: vi.fn(() => ({
          sessionId: 'sess-1',
          workspaceCwd,
          hasActivePrompt: false,
          pendingPromptCount: 0,
        })),
        getSessionLastEventId: vi.fn(() => 1),
        getSessionEventEpoch: vi.fn(() => 'epoch-1'),
        setSessionModel: overrides.setSessionModel ?? vi.fn(async () => ({})),
        sendPrompt:
          overrides.sendPrompt ??
          vi.fn(async (_sid, _req, _sig, opts) => {
            opts?.onPromptAdmitted?.();
            return { stopReason: 'end_turn' as const };
          }),
      },
      generationGuard: guard,
    } as unknown as WorkspaceRuntime;
  }

  it('applies repair model before deliverPrompt, escalates after consecutive failed rounds, ignores cancellations, and skips merged notifications', async () => {
    const ws = makeTmpDir();
    const runtime = makeTestRuntime(ws);
    const router = new PrRepairModelRouter(
      makeRepairConfig({
        modelServiceId: 'deepseek-flash(ch-a)',
        escalationModelServiceId: 'claude-sonnet-4(anthropic)',
        escalateAfterConsecutiveFailures: 2,
      }),
    );

    const sequence: string[] = [];
    let nextFailed = true;
    let nextCancelled = false;

    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        configured: true,
      },
      gate: new AutofixConcurrencyGate({ maxConcurrentRounds: 2 }),
      resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime }),
      isSessionLive: () => true,
      wakeSession: async () => ({ kind: 'restored', release: async () => {} }),
      applyRepairModel: async ({ runtime: rt, sessionId, prKey }) =>
        router.selectAndApplySessionModel({
          runtime: rt,
          sessionId,
          prKey,
          setSessionModel: async (_r, _s, modelId) => {
            sequence.push(`model:${modelId}`);
          },
        }),
      recordRepairOutcome: (prKey, outcome) => {
        sequence.push(`outcome:${outcome}`);
        router.recordPrOutcome(prKey, outcome);
      },
      deliverPrompt: async () => {
        sequence.push('deliver');
        const failed = nextFailed;
        const cancelled = nextCancelled;
        return {
          deduplicated: false,
          settled: Promise.resolve(),
          failed: () => failed,
          cancelled: () => cancelled,
        };
      },
    });

    const submitRound = async (fp: string) => {
      const res = driver.submitEvent({
        host: 'github.com',
        repo: 'org/repo',
        prNumber: 7,
        prUrl: 'https://github.com/org/repo/pull/7',
        prKey: 'github.com/org/repo#7',
        sessionId: 'sess-1',
        workspaceCwd: ws,
        reason: 'ci_failure',
        headSha: `sha-${fp}`,
        fingerprint: fp,
        summary: 'CI failed',
        detectedAt: '2026-12-19T00:00:00.000Z',
      });
      expect(res.status).toBe('started');
      if (res.status === 'started') await res.gateResult.done;
    };

    // Round 1 fails -> failure count = 1 (still primary)
    await submitRound('r1');
    // Round 2 is cancelled -> does NOT increment failure count!
    nextFailed = true;
    nextCancelled = true;
    await submitRound('r2');
    // Round 3 fails -> failure count = 2 (triggers escalation on Round 4)
    nextFailed = true;
    nextCancelled = false;
    await submitRound('r3');
    // Round 4 succeeds on escalated model -> resets failure count to 0
    nextFailed = false;
    await submitRound('r4');
    // Round 5 runs back on primary cheap model
    await submitRound('r5');

    expect(sequence).toEqual([
      'model:deepseek-flash(ch-a)',
      'deliver',
      'outcome:failed',
      'model:deepseek-flash(ch-a)',
      'deliver',
      'model:deepseek-flash(ch-a)',
      'deliver',
      'outcome:failed',
      'model:claude-sonnet-4(anthropic)',
      'deliver',
      'outcome:succeeded',
      'model:deepseek-flash(ch-a)',
      'deliver',
      'outcome:succeeded',
    ]);

    // Merged notifications (both submitEvent and observePrWatchState) must NOT
    // invoke applyRepairModel or recordRepairOutcome.
    sequence.length = 0;
    const mergedRes = driver.submitEvent({
      host: 'github.com',
      repo: 'org/repo',
      prNumber: 7,
      prUrl: 'https://github.com/org/repo/pull/7',
      prKey: 'github.com/org/repo#7',
      sessionId: 'sess-1',
      workspaceCwd: ws,
      reason: 'state_change',
      prState: 'merged',
      headSha: 'sha-merged',
      fingerprint: 'merged-7',
      summary: 'PR merged',
      detectedAt: '2026-12-19T00:01:00.000Z',
    });
    expect(mergedRes.status).toBe('closeout_dispatched');
    if (mergedRes.status === 'closeout_dispatched') await mergedRes.done;
    expect(sequence).toEqual([]);

    const observedMerged = await driver.handlePrWatchState({
      state: {
        pr: { host: 'github.com', repo: 'org/repo', number: 7 },
        observedAt: '2026-12-19T00:01:00.000Z',
        state: 'merged',
        headSha: 'sha-merged',
        headRefName: 'feat/pr-7',
        baseRefName: 'main',
      },
      recipient: {
        sessionId: 'sess-1',
        workspaceCwd: ws,
        url: 'https://github.com/org/repo/pull/7',
      },
      pending: [
        {
          key: 'state_change:merged',
          type: 'state_change',
          summary: 'PR merged',
          detectedAt: '2026-12-19T00:01:00.000Z',
        },
      ],
    });
    expect(observedMerged.deferredPendingKeys.has('state_change:merged')).toBe(
      true,
    );
    await vi.waitFor(() => expect(sequence).toEqual(['deliver']));
  });

  it('defers round without delivering prompt when repair model switch fails', async () => {
    const ws = makeTmpDir();
    const runtime = makeTestRuntime(ws);
    const deliverPrompt = vi.fn();

    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        configured: true,
      },
      gate: new AutofixConcurrencyGate({ maxConcurrentRounds: 2 }),
      resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime }),
      isSessionLive: () => true,
      wakeSession: async () => ({ kind: 'restored', release: async () => {} }),
      applyRepairModel: async () => ({
        applied: false,
        reason: 'rate_limited',
        message: 'all channels 429',
        attempts: [],
      }),
      deliverPrompt,
    });

    const res = driver.submitEvent({
      host: 'github.com',
      repo: 'org/repo',
      prNumber: 8,
      prUrl: 'https://github.com/org/repo/pull/8',
      prKey: 'github.com/org/repo#8',
      sessionId: 'sess-1',
      workspaceCwd: ws,
      reason: 'ci_failure',
      headSha: 'sha-8',
      fingerprint: 'fp-8',
      summary: 'CI failed',
      detectedAt: '2026-12-19T00:00:00.000Z',
    });
    expect(res.status).toBe('started');
    if (res.status === 'started') await res.gateResult.done;
    expect(deliverPrompt).not.toHaveBeenCalled();
  });

  it('createPrWatchDeps wires repair pool with transient setSessionModel failover before sendPrompt', async () => {
    const ws = makeTmpDir();
    const callOrder: string[] = [];
    const setSessionModel = vi.fn(
      async (
        _sid: string,
        req: { modelId: string; _meta?: Record<string, unknown> },
      ) => {
        callOrder.push(`set:${req.modelId}`);
        expect(req._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY]).toBe(false);
        if (req.modelId === 'deepseek-flash(ch-a)') {
          throw makeStatusError('429 rate limited', { status: 429 });
        }
        return {};
      },
    );
    const sendPrompt = vi.fn(async (_sid, _req, _sig, opts) => {
      callOrder.push('sendPrompt');
      opts?.onPromptAdmitted?.();
      return { stopReason: 'end_turn' as const };
    });
    const runtime = makeTestRuntime(ws, { setSessionModel, sendPrompt });
    const entry: WorkspaceEntry = {
      workspaceId: runtime.workspaceId,
      workspaceCwd: ws,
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
        guard: runtime.generationGuard!,
      },
      configuredRevision: 'rev-1',
      appliedRevision: 'rev-1',
    };
    const registry = {
      primary: runtime,
      getEntryByWorkspaceCwd: (cwd: string) => (cwd === ws ? entry : undefined),
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;

    const autofixPr = resolveAutofixPrConfig({
      centralDriver: true,
      repair: {
        modelServiceId: 'deepseek-flash(ch-a)',
        fallbackModelServiceIds: ['deepseek-flash(ch-b)'],
        cooldownMs: 60_000,
      },
    });
    const subscription = resolvePrWatchSubscription(
      resolveSessionPrWatchConfig({ events: ['ci_failure'] }, {}),
      [],
    );
    const prWatchDeps = createPrWatchDeps({
      workspaceRegistry: registry,
      subscription,
      wakeDormant: false,
      hostedGithubChannels: () => [],
      archiveCoordinator: () => new SessionArchiveCoordinator(),
      restore: async () => ({
        kind: 'restored',
        clientId: 'client-1',
        session: { sessionId: 'sess-1' } as never,
      }),
      locks: new PathMutexRegistry(),
      autofixPr,
    });

    expect(prWatchDeps.autofixCentralDriver).toBeDefined();
    expect(prWatchDeps.repairModelRouter).toBeDefined();

    const submitRes = prWatchDeps.autofixCentralDriver!.submitEvent({
      host: 'github.com',
      repo: 'org/repo',
      prNumber: 9,
      prUrl: 'https://github.com/org/repo/pull/9',
      prKey: 'github.com/org/repo#9',
      sessionId: 'sess-1',
      workspaceCwd: ws,
      reason: 'ci_failure',
      headSha: 'sha-9',
      fingerprint: 'fp-9',
      summary: 'CI failed',
      detectedAt: '2026-12-19T00:00:00.000Z',
    });
    expect(submitRes.status).toBe('started');
    if (submitRes.status === 'started') await submitRes.gateResult.done;

    expect(callOrder).toEqual([
      'set:deepseek-flash(ch-a)',
      'set:deepseek-flash(ch-b)',
      'sendPrompt',
    ]);
    expect(
      prWatchDeps.repairModelRouter!.isChannelInCooldown(
        'deepseek-flash(ch-a)',
      ),
    ).toBe(true);
  });
});
