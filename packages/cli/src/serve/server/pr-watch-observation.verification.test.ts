/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionPrVerification } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  detectPrTransitions,
  observeWorkspacePrBindings,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import { readPrWatchState, type PrWatchIdentity } from './pr-watch-store.js';

const IDENTITY: PrWatchIdentity = {
  host: 'github.com',
  repo: 'QwenLM/qwen-code',
  number: 20303,
};
const HEAD_A = 'a'.repeat(40);
const T0 = '2026-12-13T02:00:00.000Z';
const T1 = '2026-12-13T02:05:00.000Z';
const T2 = '2026-12-13T02:10:00.000Z';

const VERIFICATION: SessionPrVerification = {
  status: 'failed',
  reason: 'findings',
  headSha: HEAD_A,
  assertionsPassed: 3,
  assertionsFailed: 1,
  assertionsTotal: 4,
  updatedAt: T0,
  commentId: 'IC_verif',
};

function baseObservation(
  overrides: Partial<PrWatchObservation> = {},
): PrWatchObservation {
  return {
    state: 'open',
    headSha: HEAD_A,
    checks: 'passing',
    latestComment: null,
    unresolvedReviewThreads: 0,
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fsp.rm(dir, { recursive: true, force: true })),
  );
});

describe('pr-watch-observation verification and excerpt handling', () => {
  it('persists verification, preserves it when unobserved (undefined), and clears it on authoritative null', () => {
    const first = detectPrTransitions(
      IDENTITY,
      undefined,
      baseObservation({
        latestComment: {
          id: 'IC_verif',
          createdAt: T0,
          author: 'qwen-code-review-bot',
          excerpt: 'Sandboxed verification: not passed',
        },
        verification: VERIFICATION,
      }),
      T0,
      new Set(),
    );
    expect(first.state.verification).toEqual(VERIFICATION);
    expect(first.state.latestComment?.excerpt).toBe(
      'Sandboxed verification: not passed',
    );

    const preserved = detectPrTransitions(
      IDENTITY,
      first.state,
      baseObservation({
        latestComment: undefined,
        verification: undefined,
        unresolvedReviewThreads: undefined,
      }),
      T1,
      new Set(),
    );
    expect(preserved.state.verification).toEqual(VERIFICATION);
    expect(preserved.state.latestComment?.excerpt).toBe(
      'Sandboxed verification: not passed',
    );

    const cleared = detectPrTransitions(
      IDENTITY,
      preserved.state,
      baseObservation({
        latestComment: null,
        verification: null,
      }),
      T2,
      new Set(),
    );
    expect(cleared.state.verification).toBeUndefined();
    expect(cleared.state.latestComment).toBeUndefined();
  });

  it('forwards verification and latestComment.excerpt from viewCommentActivity and preserves on comment failure', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-verif-'),
    );
    tempDirs.push(watchDir);
    const prUrl = 'https://github.com/QwenLM/qwen-code/pull/20303';
    const bindings = [
      {
        sessionId: 's1',
        workspaceCwd: '/tmp/workspace',
        prs: [{ number: 20303, url: prUrl, state: 'open' as const }],
      },
    ];
    let mode: 'ok' | 'fail' | 'empty' = 'ok';
    let clock = Date.parse(T0);

    const runObserve = () =>
      observeWorkspacePrBindings(bindings, {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        events: new Set(),
        now: () => clock,
        viewPullRequest: async () => ({
          kind: 'ok',
          view: {
            url: prUrl,
            title: 'PR with verification',
            state: 'open',
            headSha: HEAD_A,
            checks: 'passing',
            failingChecks: [],
          },
        }),
        viewCommentActivity: async () => {
          if (mode === 'fail') {
            return { kind: 'failed', message: 'transient error' };
          }
          if (mode === 'empty') {
            return {
              kind: 'ok',
              unresolvedReviewThreads: 0,
              approvedBy: [],
            };
          }
          return {
            kind: 'ok',
            latestComment: {
              id: 'IC_verif',
              createdAt: T0,
              author: 'qwen-code-review-bot',
              excerpt: 'Sandboxed verification: not passed',
            },
            verification: VERIFICATION,
            unresolvedReviewThreads: 0,
            approvedBy: [],
          };
        },
      });

    await runObserve();
    let stored = await readPrWatchState(watchDir, IDENTITY);
    expect(stored.kind === 'state' && stored.state.verification).toEqual(
      VERIFICATION,
    );
    expect(stored.kind === 'state' && stored.state.latestComment?.excerpt).toBe(
      'Sandboxed verification: not passed',
    );

    // Failed comment read preserves both verification and excerpt.
    mode = 'fail';
    clock = Date.parse(T1);
    await runObserve();
    stored = await readPrWatchState(watchDir, IDENTITY);
    expect(stored.kind === 'state' && stored.state.verification).toEqual(
      VERIFICATION,
    );
    expect(stored.kind === 'state' && stored.state.latestComment?.excerpt).toBe(
      'Sandboxed verification: not passed',
    );

    // Authoritative empty comment observation clears old verification.
    mode = 'empty';
    clock = Date.parse(T2);
    await runObserve();
    stored = await readPrWatchState(watchDir, IDENTITY);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.verification).toBeUndefined();
      expect(stored.state.latestComment).toBeUndefined();
    }
  });

  it('routes untrusted verification publishers to the log seam on both the single and batched comment paths', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-untrusted-'),
    );
    tempDirs.push(watchDir);
    const prUrl = 'https://github.com/QwenLM/qwen-code/pull/20303';
    const bindings = [
      {
        sessionId: 's1',
        workspaceCwd: '/tmp/workspace',
        prs: [{ number: 20303, url: prUrl, state: 'open' as const }],
      },
    ];
    const logs: string[] = [];
    const viewPullRequest = async () => ({
      kind: 'ok' as const,
      view: {
        url: prUrl,
        title: 'PR with verification',
        state: 'open' as const,
        headSha: HEAD_A,
        checks: 'passing' as const,
        failingChecks: [],
      },
    });
    const emptyActivity = {
      kind: 'ok' as const,
      unresolvedReviewThreads: 0,
      approvedBy: [],
    };
    const lineFor = (login: string) =>
      `PR watch: ignoring qwen-triage:verify comment from untrusted publisher ${login}`;

    // Single-PR seam: a custom viewCommentActivity disables batch derivation.
    let singleSink: ((login: string) => void) | undefined;
    const runSingle = (now: string) =>
      observeWorkspacePrBindings(bindings, {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        events: new Set(),
        now: () => Date.parse(now),
        log: (message) => logs.push(message),
        viewPullRequest,
        viewCommentActivity: async (_url, _cwd, _env, options) => {
          singleSink = options?.onUntrustedPublisher;
          return emptyActivity;
        },
      });
    await runSingle(T0);
    expect(singleSink).toBeTypeOf('function');
    singleSink?.('qwen-code-dev-bot');
    expect(logs).toEqual([lineFor('qwen-code-dev-bot')]);

    // Batched seam: the sink must ride the batch options too.
    logs.length = 0;
    let batchSink: ((login: string) => void) | undefined;
    await observeWorkspacePrBindings(bindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      events: new Set(),
      now: () => Date.parse(T1),
      log: (message) => logs.push(message),
      viewPullRequest,
      viewCommentActivitiesBatch: async (urls, _cwd, _env, options) => {
        batchSink = options?.onUntrustedPublisher;
        return new Map(urls.map((url) => [url, emptyActivity]));
      },
    });
    expect(batchSink).toBeTypeOf('function');
    // Same login on a later sweep must not repeat the line…
    batchSink?.('qwen-code-dev-bot');
    expect(logs).toEqual([]);
    // …while a distinct login still logs its own line.
    batchSink?.('other-rotated-bot');
    expect(logs).toEqual([lineFor('other-rotated-bot')]);

    // A third sweep repeats neither identity.
    logs.length = 0;
    await runSingle(T2);
    singleSink?.('qwen-code-dev-bot');
    singleSink?.('other-rotated-bot');
    expect(logs).toEqual([]);
    singleSink?.('third-rotated-bot');
    expect(logs).toEqual([lineFor('third-rotated-bot')]);
  });

  it('persists verification through the comment-only single path and forwards the untrusted sink', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-verif-only-'),
    );
    tempDirs.push(watchDir);
    const prUrl = 'https://github.com/QwenLM/qwen-code/pull/20303';
    const bindings = [
      {
        sessionId: 's1',
        workspaceCwd: '/tmp/workspace',
        prs: [{ number: 20303, url: prUrl, state: 'open' as const }],
      },
    ];
    let clock = Date.parse(T0);
    let remarks = '1  0  0';
    let verification: SessionPrVerification | undefined = VERIFICATION;
    let viewCalls = 0;
    let commentCalls = 0;
    let commentSink: ((login: string) => void) | undefined;
    const logs: string[] = [];
    const runObserve = () =>
      observeWorkspacePrBindings(bindings, {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        events: new Set(),
        now: () => clock,
        log: (message) => logs.push(message),
        viewPullRequest: async () => {
          viewCalls += 1;
          return {
            kind: 'ok',
            view: {
              url: prUrl,
              title: 'PR with verification',
              state: 'open',
              headSha: HEAD_A,
              mergeable: 'mergeable',
              checks: 'passing',
              failingChecks: [],
              pendingChecks: [],
              checkEntries: [{ name: 'ci', status: 'success', required: true }],
            },
          };
        },
        viewCommentActivity: async (_url, _cwd, _env, options) => {
          commentCalls += 1;
          commentSink = options?.onUntrustedPublisher;
          return {
            kind: 'ok' as const,
            latestComment: {
              id: 'IC_verif',
              createdAt: T0,
              author: 'qwen-code-review-bot',
              excerpt: 'Sandboxed verification: not passed',
            },
            ...(verification ? { verification } : {}),
            reviewDecision: 'changes_requested' as const,
            unresolvedReviewThreads: 0,
            approvedBy: [],
          };
        },
        viewWatchFingerprintsBatch: async (urls) =>
          new Map(
            urls.map((url) => [
              url,
              {
                kind: 'ok' as const,
                fingerprint: {
                  status: `OPEN MERGEABLE ${HEAD_A} SUCCESS:1  0`,
                  remarks,
                  state: 'open' as const,
                  headSha: HEAD_A,
                  inFlight: false,
                },
              },
            ]),
          ),
      });

    await runObserve();
    expect(viewCalls).toBe(1);
    const initial = await readPrWatchState(watchDir, IDENTITY);
    expect(initial.kind === 'state' && initial.state.verification).toEqual(
      VERIFICATION,
    );
    expect(initial.kind === 'state' && initial.state.reviewDecision).toBe(
      'changes_requested',
    );

    viewCalls = 0;
    commentCalls = 0;
    clock = Date.parse(T1);
    remarks = '2 2026-12-16T00:05:00Z 0  1';
    verification = {
      ...VERIFICATION,
      status: 'passed',
      reason: 'merge_ready',
      assertionsPassed: 4,
      assertionsFailed: 0,
      updatedAt: T1,
    };
    await runObserve();
    expect(viewCalls).toBe(0);
    expect(commentCalls).toBe(1);
    expect(commentSink).toBeTypeOf('function');
    commentSink?.('qwen-code-dev-bot');
    expect(logs).toEqual([
      'PR watch: ignoring qwen-triage:verify comment from untrusted publisher qwen-code-dev-bot',
    ]);
    const updated = await readPrWatchState(watchDir, IDENTITY);
    expect(updated.kind === 'state' && updated.state.verification).toEqual(
      verification,
    );

    clock = Date.parse(T2);
    remarks = '3 2026-12-16T00:10:00Z 0  2';
    verification = undefined;
    await runObserve();
    expect(viewCalls).toBe(0);
    const cleared = await readPrWatchState(watchDir, IDENTITY);
    expect(
      cleared.kind === 'state' && cleared.state.verification,
    ).toBeUndefined();
  });

  it('emits ci_failure and updates evalState.verification on the fingerprint comment-only path for a subscribed binding', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-verif-comment-only-'),
    );
    tempDirs.push(watchDir);
    const prUrl = 'https://github.com/QwenLM/qwen-code/pull/20303';
    const bindings = [
      {
        sessionId: 's1',
        workspaceCwd: '/tmp/workspace',
        prs: [{ number: 20303, url: prUrl, state: 'open' as const }],
      },
    ];
    let clock = Date.parse(T0);
    let remarks = 'remarks-0';
    let verification: SessionPrVerification = {
      ...VERIFICATION,
      status: 'running',
      updatedAt: T0,
    };
    let viewCalls = 0;
    let commentCalls = 0;
    const runObserve = () =>
      observeWorkspacePrBindings(bindings, {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        events: new Set(['ci_failure']),
        now: () => clock,
        viewPullRequest: async () => {
          viewCalls += 1;
          return {
            kind: 'ok',
            view: {
              url: prUrl,
              title: 'PR with verification',
              state: 'open',
              headSha: HEAD_A,
              mergeable: 'mergeable',
              checks: 'passing',
              failingChecks: [],
              pendingChecks: [],
              checkEntries: [{ name: 'ci', status: 'success', required: true }],
            },
          };
        },
        viewCommentActivity: async () => {
          commentCalls += 1;
          return {
            kind: 'ok' as const,
            latestComment: {
              id: 'IC_verif',
              createdAt: T0,
              author: 'qwen-code-review-bot',
              excerpt: 'Sandboxed verification: not passed',
            },
            verification,
            reviewDecision: 'approved' as const,
            unresolvedReviewThreads: 0,
            approvedBy: [],
          };
        },
        viewWatchFingerprintsBatch: async (urls) =>
          new Map(
            urls.map((url) => [
              url,
              {
                kind: 'ok' as const,
                fingerprint: {
                  status: `OPEN MERGEABLE ${HEAD_A} SUCCESS:1  0`,
                  remarks,
                  state: 'open' as const,
                  headSha: HEAD_A,
                  inFlight: false,
                },
              },
            ]),
          ),
      });

    await runObserve();
    expect(viewCalls).toBe(1);
    expect(commentCalls).toBe(1);
    const baseline = await readPrWatchState(watchDir, IDENTITY);
    expect(baseline.kind).toBe('state');
    if (baseline.kind !== 'state') return;
    expect(baseline.state.evalState?.verification?.status).toBe('running');
    expect(baseline.state.pending ?? []).toHaveLength(0);

    // Comment-only tick: HEAD/CI fingerprint summary unchanged, verification flips failed.
    clock = Date.parse(T1);
    remarks = 'remarks-1';
    verification = {
      ...VERIFICATION,
      status: 'failed',
      reason: 'findings',
      updatedAt: T1,
    };
    await runObserve();
    expect(viewCalls).toBe(1);
    expect(commentCalls).toBe(2);
    const failed = await readPrWatchState(watchDir, IDENTITY);
    expect(failed.kind).toBe('state');
    if (failed.kind !== 'state') return;
    expect(failed.state.verification?.status).toBe('failed');
    expect(failed.state.evalState?.verification?.status).toBe('failed');
    expect(failed.state.evalState?.verificationFailureReportedHeadSha).toBe(
      HEAD_A,
    );
    expect(failed.state.pending?.map((entry) => entry.type)).toEqual([
      'ci_failure',
    ]);
    expect(failed.state.pending?.[0]?.summary).toContain(
      'sandboxed verification failed (findings)',
    );

    // Another comment-only tick with the same head still failed must not enqueue a duplicate.
    clock = Date.parse(T2);
    remarks = 'remarks-2';
    await runObserve();
    expect(viewCalls).toBe(1);
    const repeated = await readPrWatchState(watchDir, IDENTITY);
    expect(repeated.kind === 'state' && repeated.state.pending).toHaveLength(1);
  });
});
