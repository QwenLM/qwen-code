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
const first = 'a'.repeat(40);
const second = 'b'.repeat(40);
const passed = {
  prKey,
  headSha: first,
  status: 'passed',
  scenario: 'Local daemon reload',
  evidence: 'GET returned 200',
  ab: 'base 500 vs head 200',
  mutation: 'removing guard restored 500',
} as const;
const stages = ['open_ended', 'open_ended', 'adversarial', 'real_verification'];

function rig(
  verify: AuditSessionRunner,
  maxAuditRounds = 8,
  reuseSession = false,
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
    },
    resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime }),
    onFindingsFixRequest: fix,
    runReadOnlyAuditSession: async (request) => {
      requests.push(request);
      if (request.stage === 'real_verification') return verify(request);
      return {
        auditSessionId: reuseSession ? 'reused' : `audit-${requests.length}`,
        outputText: `AUDIT_RESULT_BEGIN\nVERDICT: CLEAN\nPR: org/repo#1\nHEAD: ${request.headSha}\nSUMMARY: prior-secret\nAUDIT_RESULT_END`,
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
      },
      recipient: {
        workspaceCwd: '/repo',
        sessionId: 'owner',
        url: 'https://github.com/org/repo/pull/1',
      },
      hasActionableIssue,
      strict,
    }).status;
  const state = () => pipeline.getSnapshot().states[prKey];
  return { pipeline, requests, fix, spawnOrAttach, observe, state };
}

function result(realVerification?: RealVerificationReport) {
  return {
    outputText: `AUDIT_RESULT_BEGIN\nVERDICT: CLEAN\nPR: org/repo#1\nHEAD: ${first}\nAUDIT_RESULT_END`,
    realVerification,
  };
}

describe('Strict HEAD verification', () => {
  it('upgrades ordinary clean, deduplicates, isolates rounds and snapshots, and starts again after clean', async () => {
    const { pipeline, requests, observe, state } = rig(async ({ headSha }) =>
      result({ ...passed, headSha }),
    );
    expect(observe(first, false)).toBe('not_eligible');
    expect(observe(first, true, undefined, true)).toBe(
      'blocked_by_active_issue',
    );
    expect(
      observe(first, true, {
        phase: 'clean',
        auditedHeadSha: first,
        targetHeadSha: first,
        openEndedCleanRounds: 1,
        totalRounds: 1,
      }),
    ).toBe('started');
    expect(observe()).toBe('already_running');
    await pipeline.waitForIdle();
    expect(requests.map((r) => r.stage)).toEqual(stages);
    expect(requests[1].promptText).not.toContain('prior-secret');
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
    Object.assign(state().realEnv!, { evidence: 'corrupt' });
    expect(state().realEnv?.evidence).toContain('removing guard');
    expect(observe()).toBe('already_audited');
    expect(observe(second)).toBe('started');
    await pipeline.waitForIdle();
    expect(state()).toMatchObject({
      phase: 'clean',
      auditedHeadSha: second,
      totalRounds: 4,
    });
  });

  it('does not count a repeated session as a second blind review', async () => {
    const { pipeline, observe, state } = rig(
      async () => result(passed),
      8,
      true,
    );
    observe();
    await pipeline.waitForIdle();
    expect(state()).toMatchObject({
      phase: 'needs_human',
      totalRounds: 2,
      lastSummary: expect.stringContaining('independent'),
    });
  });

  it('does not spawn or elevate the PLAN verifier', async () => {
    const { pipeline, observe, state, spawnOrAttach } = rig(
      runBridgeReadOnlyAuditSession,
    );
    expect(observe()).toBe('started');
    await pipeline.waitForIdle();
    expect(spawnOrAttach).not.toHaveBeenCalled();
    expect(state()).toMatchObject({
      phase: 'needs_human',
      realEnv: { status: 'blocked', evidence: expect.stringContaining('PLAN') },
    });
    expect(observe()).toBe('needs_human');
    expect(observe(second)).toBe('started');
    await pipeline.waitForIdle();
    expect(state().totalRounds).toBe(4);
  });

  it.each([
    undefined,
    { ...passed, prKey: 'other' },
    { ...passed, headSha: second },
    { ...passed, scenario: 'none' },
    { ...passed, ab: '' },
    { ...passed, mutation: 'N/A' },
    { ...passed, evidence: '\x1b[31m\x07' },
    { ...passed, status: 'unknown' },
    { ...passed, status: 'not_applicable', evidence: 'permission denied' },
    {
      ...passed,
      status: 'not_applicable',
      noExecutableChange: true,
      evidence: 'unknown',
    },
    { ...passed, status: 'inconclusive' },
    { ...passed, status: 'failed', evidence: '' },
  ])(
    'rejects missing, uncertain or mismatched proof even with CLEAN text (#%#)',
    async (report) => {
      const { pipeline, observe, state, fix } = rig(async () =>
        result(report as RealVerificationReport),
      );
      observe();
      await pipeline.waitForIdle();
      expect(state()).toMatchObject({
        phase: 'needs_human',
        realEnv: { status: 'inconclusive' },
      });
      expect(state().auditedHeadSha).toBeUndefined();
      expect(fix).not.toHaveBeenCalled();
    },
  );

  it('accepts a scoped non-executable change', async () => {
    const { pipeline, observe, state } = rig(async () =>
      result({
        prKey,
        headSha: first,
        status: 'not_applicable',
        noExecutableChange: true,
        evidence: 'Only README spelling changed',
      }),
    );
    observe();
    await pipeline.waitForIdle();
    expect(state()).toMatchObject({
      phase: 'clean',
      realEnv: { status: 'not_applicable' },
    });
  });

  it.each([5, 8])(
    'routes failure once and carries the %i round cap over repair',
    async (cap) => {
      const { pipeline, observe, requests, state, fix } = rig(
        async ({ headSha }) =>
          result(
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
      observe();
      await pipeline.waitForIdle();
      expect(state()).toMatchObject({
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
      observe(second);
      await pipeline.waitForIdle();
      expect(requests.map((r) => r.stage)).toEqual(
        [...stages, ...stages].slice(0, cap),
      );
      expect(state()).toMatchObject({
        totalRounds: cap,
        phase: cap === 5 ? 'needs_human' : 'clean',
      });
      expect(state().realEnv?.status).toBe(cap === 5 ? undefined : 'passed');
      expect(fix).toHaveBeenCalledTimes(1);
    },
  );

  it('audits a repaired CI rerun that needed no push', async () => {
    const { pipeline, observe, state } = rig(async () => result(passed));
    pipeline.recordRepairDispatched({
      prKey,
      identity: pr,
      preFixHeadSha: first,
    });
    expect(observe()).toBe('started');
    await pipeline.waitForIdle();
    expect(state().auditedHeadSha).toBe(first);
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
      if (headSha === second) return result({ ...passed, headSha });
      ready();
      await gate;
      return result({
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
    const seenRequests: AuditSessionRunRequest[] = [];
    const runtime = {
      trusted: true,
      bridge: { spawnOrAttach: vi.fn() },
    } as unknown as WorkspaceRuntime;
    const pipeline = new AutofixPostFixAuditPipeline({
      config: {
        ...DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
        enabled: true,
        modelServiceId: 'review-model',
        fallbackModelServiceIds: ['fallback-model'],
        openEndedCleanRounds: 2,
        adversarial: true,
        maxAuditRounds: 8,
      },
      resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime }),
      listAvailableModels: async () => {
        modelListCalls += 1;
        // Available during the 3 LLM stages, empty afterwards.
        return modelListCalls <= 3
          ? { models: [{ modelServiceId: 'review-model' }] }
          : { models: [] };
      },
      onFindingsFixRequest: vi.fn(() => ({ accepted: true as const })),
      runReadOnlyAuditSession: async (request) => {
        seenRequests.push(request);
        if (request.stage === 'real_verification') {
          return result({ ...passed, headSha: request.headSha });
        }
        return {
          auditSessionId: `audit-${seenRequests.length}`,
          appliedModelServiceId: 'review-model',
          appliedReasoningEffort: 'high',
          outputText: `AUDIT_RESULT_BEGIN\nVERDICT: CLEAN\nPR: org/repo#1\nHEAD: ${request.headSha}\nAUDIT_RESULT_END`,
        };
      },
    });
    pipeline.observePrState({
      prKey,
      state: {
        pr,
        state: 'open',
        checks: 'passing',
        mergeable: 'mergeable',
        headSha: first,
        baseRefName: 'release-1.0',
        headRefName: 'feat/strict-verify',
      },
      recipient: {
        workspaceCwd: '/repo',
        sessionId: 'owner',
        url: 'https://github.com/org/repo/pull/1',
      },
      hasActionableIssue: false,
      strict: true,
    });
    await pipeline.waitForIdle();
    expect(modelListCalls).toBe(3);
    const realReq = seenRequests.find((r) => r.stage === 'real_verification');
    expect(realReq).toMatchObject({
      baseRefName: 'release-1.0',
      headRefName: 'feat/strict-verify',
    });
    expect(realReq?.modelServiceId).toBeUndefined();
    expect(pipeline.getSnapshot().states[prKey]).toMatchObject({
      phase: 'clean',
      strict: true,
      auditedHeadSha: first,
      lastModelServiceId: 'review-model',
      lastReasoningEffort: 'high',
      realEnv: { status: 'passed' },
    });
  });
});
