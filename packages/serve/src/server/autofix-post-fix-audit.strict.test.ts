/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  AutofixPostFixAuditPipeline,
  runBridgeReadOnlyAuditSession,
  type AuditSessionRunner,
  type AuditSessionRunRequest,
  type RealVerificationReport,
} from './autofix-post-fix-audit.js';
import { DEFAULT_AUTOFIX_PR_AUDIT_CONFIG } from './pr-watch-config.js';
import type { PrWatchState } from './pr-watch-store.js';

const pr = { host: 'github.com', repo: 'org/repo', number: 1 };
const prKey = 'github.com/org/repo#1';
const recipient = {
  workspaceCwd: '/repo',
  sessionId: 'owner',
  url: 'https://github.com/org/repo/pull/1',
};
const first = 'a'.repeat(40);
const second = 'b'.repeat(40);
const stages = ['open_ended', 'open_ended', 'adversarial', 'real_verification'];
const passed = {
  prKey,
  headSha: first,
  status: 'passed',
  scenario: 'Local daemon reload',
  evidence: 'GET returned 200',
  ab: 'base 500 vs head 200',
  mutation: 'removing guard restored 500',
} as const;
const clean = (headSha: string) =>
  `AUDIT_RESULT_BEGIN\nVERDICT: CLEAN\nPR: org/repo#1\nHEAD: ${headSha}\nSUMMARY: prior-secret\nAUDIT_RESULT_END`;
const result = (
  headSha = first,
  realVerification?: RealVerificationReport,
) => ({
  outputText: clean(headSha),
  realVerification,
});

function rig(
  verify: AuditSessionRunner,
  maxAuditRounds = 8,
  reuseSession = false,
  extra: {
    config?: Partial<typeof DEFAULT_AUTOFIX_PR_AUDIT_CONFIG>;
    listAvailableModels?: NonNullable<
      ConstructorParameters<
        typeof AutofixPostFixAuditPipeline
      >[0]['listAvailableModels']
    >;
    auditReply?: (request: AuditSessionRunRequest) => Record<string, unknown>;
    state?: Partial<PrWatchState>;
  } = {},
) {
  const requests: AuditSessionRunRequest[] = [];
  const fix = vi.fn(() => ({ accepted: true as const }));
  const spawnOrAttach = vi.fn();
  const runtime = {
    trusted: true,
    bridge: { spawnOrAttach },
  } as unknown as WorkspaceRuntime;
  const pipeline = new AutofixPostFixAuditPipeline({
    config: {
      ...DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
      enabled: true,
      openEndedCleanRounds: 1,
      adversarial: false,
      maxAuditRounds,
      ...extra.config,
    },
    resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime }),
    ...(extra.listAvailableModels
      ? { listAvailableModels: extra.listAvailableModels }
      : {}),
    onFindingsFixRequest: fix,
    runReadOnlyAuditSession: async (request) => {
      requests.push(request);
      if (request.stage === 'real_verification') return verify(request);
      return {
        auditSessionId: reuseSession ? 'reused' : `audit-${requests.length}`,
        outputText: clean(request.headSha),
        ...(extra.auditReply ? extra.auditReply(request) : {}),
      };
    },
  });
  const observe = (
    headSha = first,
    strict = true,
    audit?: PrWatchState['audit'],
    hasActionableIssue = false,
  ) =>
    pipeline.observePrState({
      prKey,
      state: {
        pr,
        state: 'open',
        checks: 'passing',
        mergeable: 'mergeable',
        headSha,
        audit,
        ...extra.state,
      },
      recipient,
      hasActionableIssue,
      strict,
    }).status;
  const state = () => pipeline.getSnapshot().states[prKey];
  const run = async (...args: Parameters<typeof observe>) => {
    const status = observe(...args);
    await pipeline.waitForIdle();
    return { status, state: state() };
  };
  return { pipeline, requests, fix, spawnOrAttach, observe, run, state };
}

describe('Strict HEAD verification', () => {
  it('upgrades ordinary clean, deduplicates, isolates rounds and snapshots, and starts again after clean', async () => {
    const { pipeline, requests, observe, state, run } = rig(
      async ({ headSha }) => result(headSha, { ...passed, headSha }),
    );
    expect(observe(first, false)).toBe('not_eligible');
    expect(observe(first, true, undefined, true)).toBe(
      'blocked_by_active_issue',
    );
    const priorClean = {
      phase: 'clean' as const,
      auditedHeadSha: first,
      targetHeadSha: first,
      openEndedCleanRounds: 1,
      totalRounds: 1,
    };
    expect(observe(first, true, priorClean)).toBe('started');
    expect(observe()).toBe('already_running');
    await pipeline.waitForIdle();
    expect(requests.map((r) => r.stage)).toEqual(stages);
    expect(requests[3].promptText).toContain('A/B and mutation');
    expect(state()).toMatchObject({
      phase: 'clean',
      strict: true,
      auditedHeadSha: first,
      totalRounds: 4,
      realEnv: {
        status: 'passed',
        evidence: expect.stringContaining('GET returned 200'),
      },
    });
    expect(observe()).toBe('already_audited');
    const nextRun = await run(second);
    expect(nextRun.status).toBe('started');
    expect(nextRun.state).toMatchObject({
      phase: 'clean',
      auditedHeadSha: second,
      totalRounds: 4,
    });
  });

  it('does not count a repeated session as a second blind review and does not spawn the PLAN verifier', async () => {
    const reused = rig(async () => result(first, passed), 8, true);
    expect((await reused.run()).state).toMatchObject({
      phase: 'needs_human',
      totalRounds: 2,
      lastSummary: expect.stringContaining('independent'),
    });

    const plan = rig(runBridgeReadOnlyAuditSession);
    const firstPlan = await plan.run();
    expect(firstPlan.status).toBe('started');
    expect(plan.spawnOrAttach).not.toHaveBeenCalled();
    expect(firstPlan.state).toMatchObject({
      phase: 'needs_human',
      realEnv: { status: 'blocked', evidence: expect.stringContaining('PLAN') },
    });
    expect((await plan.run(second)).state.totalRounds).toBe(4);
  });

  const bad = (over: Record<string, unknown>) => ({ ...passed, ...over });
  const na = (evidence: string, ok = true) =>
    bad({
      status: 'not_applicable',
      ...(ok ? { noExecutableChange: true } : {}),
      evidence,
    });
  it.each([
    [undefined, 'needs_human'],
    [bad({ prKey: 'other' }), 'needs_human'],
    [bad({ headSha: second }), 'needs_human'],
    [bad({ status: 'unknown' }), 'needs_human'],
    [na('permission denied', false), 'needs_human'],
    [na('unknown'), 'needs_human'],
    [bad({ status: 'inconclusive' }), 'needs_human'],
    [bad({ status: 'failed', evidence: '' }), 'needs_human'],
    [na('Only README spelling changed'), 'clean'],
  ] as const)(
    'validates real verification proof even with CLEAN text (#%#)',
    async (report, phase) => {
      const { run, fix } = rig(async () =>
        result(first, report as unknown as RealVerificationReport),
      );
      const { state } = await run();
      expect(state.phase).toBe(phase);
      if (phase === 'needs_human') {
        expect(state).toMatchObject({ realEnv: { status: 'inconclusive' } });
        expect(fix).not.toHaveBeenCalled();
      } else {
        expect(state).toMatchObject({
          realEnv: { status: 'not_applicable' },
        });
      }
    },
  );

  it.each([5, 8])(
    'routes failure once and carries the %i round cap over repair',
    async (cap) => {
      const { pipeline, observe, requests, run, fix } = rig(
        async ({ headSha }) =>
          result(
            headSha,
            headSha === first
              ? {
                  prKey,
                  headSha,
                  status: 'failed',
                  evidence: 'GET returned 500',
                }
              : { ...passed, headSha },
          ),
        cap,
      );
      const firstRun = await run();
      expect(firstRun.state).toMatchObject({
        phase: 'findings_queued',
        realEnv: { status: 'failed' },
        openEndedCleanRounds: 0,
      });
      expect(fix).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: 'real_verification',
          findings: ['GET returned 500'],
          sessionId: 'owner',
        }),
      );
      expect(observe()).toBe('awaiting_fix_push');
      pipeline.recordRepairDispatched({
        prKey,
        identity: pr,
        preFixHeadSha: first,
      });
      expect(observe()).toBe('awaiting_fix_push');
      const repaired = await run(second);
      expect(requests.map((r) => r.stage)).toEqual(
        [...stages, ...stages].slice(0, cap),
      );
      expect(repaired.state).toMatchObject({
        totalRounds: cap,
        phase: cap === 5 ? 'needs_human' : 'clean',
      });
      expect(repaired.state.realEnv?.status).toBe(
        cap === 5 ? undefined : 'passed',
      );
      expect(fix).toHaveBeenCalledTimes(1);
    },
  );

  it('audits a repaired CI rerun and manual re-audit strictly', async () => {
    const { pipeline, run } = rig(async () => result(first, passed));
    pipeline.recordRepairDispatched({
      prKey,
      identity: pr,
      preFixHeadSha: first,
    });
    const done = await run();
    expect(done.status).toBe('started');
    expect(done.state.auditedHeadSha).toBe(first);

    const manual = rig(async ({ headSha }) =>
      result(headSha, { ...passed, headSha }),
    );
    manual.pipeline.triggerManualAudit({
      prKey,
      identity: pr,
      headSha: first,
      strict: true,
      recipient,
      force: true,
    });
    await manual.pipeline.waitForIdle();
    expect(manual.requests.map((r) => r.stage)).toEqual(stages);
    expect(manual.state()).toMatchObject({
      strict: true,
      phase: 'clean',
      realEnv: { status: 'passed' },
    });
  });

  it('discards a late failure after supersession', async () => {
    let ready!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { pipeline, observe, state, fix } = rig(async ({ headSha }) => {
      if (headSha === second) return result(headSha, { ...passed, headSha });
      ready();
      await gate;
      return result(headSha, {
        prKey,
        headSha,
        status: 'failed',
        evidence: 'GET returned 500',
      });
    });
    observe();
    await started;
    expect(state().phase).toBe('real_verification');
    expect(observe(second)).toBe('queued');
    expect(observe('c'.repeat(40))).toBe('queued');
    expect(observe(second)).toBe('queued');
    release();
    await pipeline.waitForIdle();
    expect(state()).toMatchObject({ phase: 'clean', auditedHeadSha: second });
    expect(fix).not.toHaveBeenCalled();
  });

  it('bypasses LLM model routing for real_verification while forwarding refs and keeping review model', async () => {
    let modelListCalls = 0;
    const { requests, run } = rig(
      async ({ headSha }) => result(headSha, { ...passed, headSha }),
      8,
      false,
      {
        config: {
          modelServiceId: 'review-model',
          fallbackModelServiceIds: ['fallback-model'],
          openEndedCleanRounds: 2,
          adversarial: true,
        },
        listAvailableModels: async () => {
          modelListCalls += 1;
          // Available during the 3 LLM stages, empty afterwards.
          return modelListCalls <= 3
            ? { models: [{ modelServiceId: 'review-model' }] }
            : { models: [] };
        },
        auditReply: () => ({
          appliedModelServiceId: 'review-model',
          appliedReasoningEffort: 'high',
        }),
        state: {
          baseRefName: 'release-1.0',
          headRefName: 'feat/strict-verify',
        },
      },
    );
    const { state } = await run();
    expect(modelListCalls).toBe(3);
    const realReq = requests.find((r) => r.stage === 'real_verification');
    expect(realReq).toMatchObject({
      baseRefName: 'release-1.0',
      headRefName: 'feat/strict-verify',
    });
    expect(realReq?.modelServiceId).toBeUndefined();
    expect(state).toMatchObject({
      phase: 'clean',
      strict: true,
      auditedHeadSha: first,
      lastModelServiceId: 'review-model',
      lastReasoningEffort: 'high',
      realEnv: { status: 'passed' },
    });
  });
});
