/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FetchGitHubPullRequestCommentActivityResult,
  FetchGitHubPullRequestViewResult,
  FetchGitHubPullRequestWatchFingerprintResult,
  FetchGitHubWorkflowRunSupplementsResult,
  GitHubPullRequestView,
  GitHubPullRequestWatchFingerprint,
  GitHubWorkflowRunSupplements,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import { AutofixCentralDriver } from './autofix-central-driver.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import { PR_WATCH_NO_CHECKS_MS } from './pr-watch-evaluator.js';
import {
  PR_WATCH_FINGERPRINT_REREAD_MS,
  detectPrTransitions,
  observeWorkspacePrBindings,
  planPrWatchRead,
  prWatchIdentityFromUrl,
} from './pr-watch-observation.js';
import {
  parsePrWatchState,
  prWatchFilePath,
  readPrWatchState,
  writePrWatchState,
  type PrTransitionType,
  type PrWatchState,
} from './pr-watch-store.js';

const T0 = '2026-12-16T00:00:00.000Z';
const T0_MS = Date.parse(T0);

function prUrl(n: number, host = 'github.com'): string {
  return `https://${host}/o/r/pull/${n}`;
}

function binding(n: number, host = 'github.com'): SessionPrBindingSummary {
  return {
    sessionId: `s-${n}`,
    workspaceCwd: '/ws',
    updatedAt: T0,
    prs: [{ number: n, url: prUrl(n, host), role: 'fix' }],
  };
}

function makeView(
  n: number,
  overrides: Partial<GitHubPullRequestView> = {},
): GitHubPullRequestView {
  return {
    url: prUrl(n),
    title: `PR #${n}`,
    headSha: String(n).padStart(40, 'a'),
    state: 'open',
    mergeable: 'mergeable',
    checks: 'passing',
    failingChecks: [],
    pendingChecks: [],
    checkEntries: [{ name: 'ci', status: 'success', required: true }],
    ...overrides,
  };
}

function makeFingerprint(
  n: number,
  overrides: Partial<GitHubPullRequestWatchFingerprint> = {},
): GitHubPullRequestWatchFingerprint {
  return {
    status: `OPEN MERGEABLE ${String(n).padStart(40, 'a')} SUCCESS:1  0`,
    remarks: '1  0  0',
    state: 'open',
    headSha: String(n).padStart(40, 'a'),
    inFlight: false,
    ...overrides,
  };
}

describe('pr-watch S2/S3: fingerprints, read planning, supplements & central suppression', () => {
  let watchDir: string;
  let locks: PathMutexRegistry;

  beforeEach(() => {
    watchDir = mkdtempSync(path.join(tmpdir(), 'pr-watch-fp-obs-'));
    locks = new PathMutexRegistry();
  });

  afterEach(() => {
    rmSync(watchDir, { recursive: true, force: true });
  });

  describe('planPrWatchRead', () => {
    const baseState: PrWatchState = {
      pr: { host: 'github.com', repo: 'o/r', number: 1 },
      headSha: 'a'.repeat(40),
      state: 'open',
      evalState: {
        startedAt: T0,
        headSha: 'a'.repeat(40),
        failedChecks: [],
        passed: true,
        passedChecks: ['ci'],
        checksPending: false,
        checksAwaitedSince: null,
        conflicting: false,
      },
      watchFingerprint: {
        status: 'OPEN MERGEABLE aaaa SUCCESS:1  0',
        remarks: '1  0  0',
        observedAt: T0,
        inFlight: false,
        remarksComplete: true,
      },
    };
    const sameFp: GitHubPullRequestWatchFingerprint = {
      status: baseState.watchFingerprint!.status,
      remarks: baseState.watchFingerprint!.remarks,
      state: 'open',
      headSha: 'a'.repeat(40),
      inFlight: false,
    };

    it('skips detail and comments when quiet PR fingerprint is unchanged within 30m', () => {
      expect(
        planPrWatchRead(baseState, sameFp, false, T0_MS + 5 * 60_000),
      ).toEqual({ detail: false, comments: false });
    });

    it('requests comments when remarks change and both detail and comments when the 30m safety reread expires', () => {
      expect(
        planPrWatchRead(
          baseState,
          { ...sameFp, remarks: '2 2026-12-16T00:05:00Z 0  0' },
          false,
          T0_MS + 5 * 60_000,
        ),
      ).toEqual({ detail: false, comments: true });

      expect(
        planPrWatchRead(
          baseState,
          sameFp,
          false,
          T0_MS + PR_WATCH_FINGERPRINT_REREAD_MS,
        ),
      ).toEqual({ detail: true, comments: true });
    });

    it('requests detail when the stored fingerprint is inFlight even if the fresh one is not', () => {
      expect(
        planPrWatchRead(
          {
            ...baseState,
            watchFingerprint: {
              ...baseState.watchFingerprint!,
              inFlight: true,
            },
          },
          sameFp,
          false,
          T0_MS + 5 * 60_000,
        ),
      ).toEqual({ detail: true, comments: false });
    });

    it('requests detail only when status changes, inFlight is true, or 15m no-checks timer expires', () => {
      expect(
        planPrWatchRead(
          baseState,
          { ...sameFp, status: 'OPEN MERGEABLE bbbb SUCCESS:1  0' },
          false,
          T0_MS + 5 * 60_000,
        ),
      ).toEqual({ detail: true, comments: false });

      expect(
        planPrWatchRead(
          baseState,
          { ...sameFp, inFlight: true },
          false,
          T0_MS + 5 * 60_000,
        ),
      ).toEqual({ detail: true, comments: false });

      const waitingNoChecks: PrWatchState = {
        ...baseState,
        evalState: {
          ...baseState.evalState!,
          checksPending: true,
          checksAwaitedSince: T0,
        },
      };
      expect(
        planPrWatchRead(
          waitingNoChecks,
          sameFp,
          false,
          T0_MS + PR_WATCH_NO_CHECKS_MS,
        ),
      ).toEqual({ detail: true, comments: false });
    });
  });

  it('skips full view and comment queries on quiet PRs across 25 PRs in a single fingerprint call', async () => {
    const bindings = Array.from({ length: 25 }, (_, i) => binding(i + 1));
    const viewBatch = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestViewResult>> => {
        const out = new Map<string, FetchGitHubPullRequestViewResult>();
        for (const u of urls) {
          const n = Number(u.split('/').pop());
          out.set(u, { kind: 'ok', view: makeView(n) });
        }
        return out;
      },
    );
    const commentBatch = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestCommentActivityResult>> => {
        const out = new Map<
          string,
          FetchGitHubPullRequestCommentActivityResult
        >();
        for (const u of urls) {
          out.set(u, {
            kind: 'ok',
            unresolvedReviewThreads: 0,
            approvedBy: [],
          });
        }
        return out;
      },
    );
    const fpBatch = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestWatchFingerprintResult>> => {
        const out = new Map<
          string,
          FetchGitHubPullRequestWatchFingerprintResult
        >();
        for (const u of urls) {
          const n = Number(u.split('/').pop());
          out.set(u, { kind: 'ok', fingerprint: makeFingerprint(n) });
        }
        return out;
      },
    );

    let clock = T0_MS;
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>(['ci_failure', 'checks_passed']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      now: () => clock,
    };

    // Tick 1: unbaselined PRs run 1 fingerprint batch (25) + 2 view batches (20+5) + 3 comment batches (15+5, then 5).
    const first = await observeWorkspacePrBindings(bindings, deps);
    expect(first).toEqual({ consumed: 25, observed: 25, failed: 0 });
    expect(fpBatch).toHaveBeenCalledTimes(1);
    expect(viewBatch).toHaveBeenCalledTimes(2);
    expect(commentBatch).toHaveBeenCalledTimes(3);

    const file1 = prWatchFilePath(watchDir, prWatchIdentityFromUrl(prUrl(1))!);
    const mtimeBefore = statSync(file1).mtimeMs;

    // Tick 2 (5 minutes later, all 25 quiet): 1 fingerprint call, 0 view calls, 0 comment calls, 0 disk rewrites.
    viewBatch.mockClear();
    commentBatch.mockClear();
    fpBatch.mockClear();
    clock += 5 * 60_000;

    const second = await observeWorkspacePrBindings(bindings, deps);
    expect(second).toEqual({ consumed: 25, observed: 0, failed: 0 });
    expect(fpBatch).toHaveBeenCalledTimes(1);
    expect(viewBatch).not.toHaveBeenCalled();
    expect(commentBatch).not.toHaveBeenCalled();
    expect(statSync(file1).mtimeMs).toBe(mtimeBefore);
  });

  it('discovers a new approval-gated run on a quiet green cross-repo PR at the 30m safety reread', async () => {
    const url = prUrl(21);
    const sha = 'f'.repeat(40);
    const view = makeView(21, {
      headSha: sha,
      checks: 'passing',
      isCrossRepository: true,
      headRepositoryOwner: 'contributor',
      checkEntries: [{ name: 'ci', status: 'success', required: true }],
    });
    const viewBatch = vi.fn(
      async () => new Map([[url, { kind: 'ok' as const, view }]]),
    );
    const commentBatch = vi.fn(
      async () =>
        new Map([
          [
            url,
            {
              kind: 'ok' as const,
              unresolvedReviewThreads: 0,
              approvedBy: [],
            },
          ],
        ]),
    );
    const fpBatch = vi.fn(
      async () =>
        new Map([
          [url, { kind: 'ok' as const, fingerprint: makeFingerprint(21) }],
        ]),
    );
    const supplements = vi.fn(
      async (
        _input: unknown,
      ): Promise<FetchGitHubWorkflowRunSupplementsResult> => ({
        kind: 'ok',
        supplements: {
          approvalChecks: [],
          unfinishedChecks: [],
          approvalLookupFailed: false,
          unfinishedLookupFailed: false,
        },
      }),
    );
    let clock = T0_MS;
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>(['checks_awaiting_approval']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      viewWorkflowRunSupplements: supplements,
      now: () => clock,
    };

    await observeWorkspacePrBindings([binding(21)], deps);
    expect(supplements).toHaveBeenCalledTimes(1);
    expect(supplements.mock.calls[0]?.[0]).toMatchObject({
      checkApprovals: true,
      checkUnfinished: false,
    });
    viewBatch.mockClear();
    commentBatch.mockClear();
    fpBatch.mockClear();
    supplements.mockClear();

    clock = T0_MS + 5 * 60_000;
    await observeWorkspacePrBindings([binding(21)], deps);
    expect(fpBatch).toHaveBeenCalledTimes(1);
    expect(viewBatch).not.toHaveBeenCalled();
    expect(commentBatch).not.toHaveBeenCalled();
    expect(supplements).not.toHaveBeenCalled();

    supplements.mockResolvedValueOnce({
      kind: 'ok',
      supplements: {
        approvalChecks: [
          {
            name: 'deploy-preview',
            status: 'action-required',
            url: 'https://github.com/o/r/actions/runs/777',
          },
        ],
        unfinishedChecks: [],
        approvalLookupFailed: false,
        unfinishedLookupFailed: false,
      },
    });
    clock = T0_MS + PR_WATCH_FINGERPRINT_REREAD_MS + 60_000;
    await observeWorkspacePrBindings([binding(21)], deps);
    expect(viewBatch).toHaveBeenCalledTimes(1);
    expect(supplements).toHaveBeenCalledTimes(1);
    expect(supplements.mock.calls[0]?.[0]).toMatchObject({
      checkApprovals: true,
      checkUnfinished: true,
    });
    const stored = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(url)!,
    );
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.checks).toBe('pending');
      expect(stored.state.awaitingApprovalChecks).toEqual(['deploy-preview']);
      expect(stored.state.pending?.map((p) => p.type)).toEqual([
        'checks_awaiting_approval',
      ]);
    }
  });

  it('does not let comments-only reads postpone the cross-repo 30m detail reread', async () => {
    const url = prUrl(22);
    const sha = 'e'.repeat(40);
    const view = makeView(22, {
      headSha: sha,
      checks: 'passing',
      isCrossRepository: true,
      headRepositoryOwner: 'contributor',
      checkEntries: [{ name: 'ci', status: 'success', required: true }],
    });
    let currentFp = makeFingerprint(22, {
      status: `OPEN MERGEABLE ${sha} SUCCESS:1  0`,
      headSha: sha,
    });
    let approvalChecks: GitHubWorkflowRunSupplements['approvalChecks'] = [];
    let unfinishedChecks: GitHubWorkflowRunSupplements['unfinishedChecks'] = [];
    const viewBatch = vi.fn(
      async () => new Map([[url, { kind: 'ok' as const, view }]]),
    );
    const commentBatch = vi.fn(
      async () =>
        new Map([
          [
            url,
            {
              kind: 'ok' as const,
              unresolvedReviewThreads: 0,
              approvedBy: [],
            },
          ],
        ]),
    );
    const fpBatch = vi.fn(
      async () =>
        new Map([[url, { kind: 'ok' as const, fingerprint: currentFp }]]),
    );
    const supplements = vi.fn(
      async (
        _input: unknown,
      ): Promise<FetchGitHubWorkflowRunSupplementsResult> => ({
        kind: 'ok',
        supplements: {
          approvalChecks,
          unfinishedChecks,
          approvalLookupFailed: false,
          unfinishedLookupFailed: false,
        },
      }),
    );
    let clock = T0_MS;
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>(['checks_awaiting_approval']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      viewWorkflowRunSupplements: supplements,
      now: () => clock,
    };

    await observeWorkspacePrBindings([binding(22)], deps);
    expect(supplements).toHaveBeenCalledTimes(1);
    expect(supplements.mock.calls[0]?.[0]).toMatchObject({
      checkApprovals: true,
      checkUnfinished: false,
    });
    viewBatch.mockClear();
    commentBatch.mockClear();
    fpBatch.mockClear();
    supplements.mockClear();

    // T0+25m: comment churn refreshes the comments clock only.
    clock = T0_MS + 25 * 60_000;
    currentFp = makeFingerprint(22, {
      status: `OPEN MERGEABLE ${sha} SUCCESS:1  0`,
      remarks: '2 2026-12-16T00:25:00Z 0  0',
      headSha: sha,
    });
    await observeWorkspacePrBindings([binding(22)], deps);
    expect(viewBatch).not.toHaveBeenCalled();
    expect(commentBatch).toHaveBeenCalledTimes(1);
    expect(supplements).not.toHaveBeenCalled();
    const afterComments = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(url)!,
    );
    expect(afterComments.kind).toBe('state');
    if (afterComments.kind === 'state') {
      expect(afterComments.state.watchFingerprint?.observedAt).toBe(
        new Date(clock).toISOString(),
      );
      expect(afterComments.state.detailObservedAt).toBe(T0);
    }

    // T0+31m: only 6m after the comment read, but 31m after the last full view.
    commentBatch.mockClear();
    supplements.mockClear();
    approvalChecks = [
      {
        name: 'deploy-preview',
        status: 'action-required',
        url: 'https://github.com/o/r/actions/runs/888',
      },
    ];
    unfinishedChecks = [
      {
        name: 'Queued Build',
        status: 'pending',
        url: 'https://github.com/o/r/actions/runs/555',
      },
    ];
    clock = T0_MS + 31 * 60_000;
    await observeWorkspacePrBindings([binding(22)], deps);
    expect(viewBatch).toHaveBeenCalledTimes(1);
    expect(commentBatch).not.toHaveBeenCalled();
    expect(supplements).toHaveBeenCalledTimes(1);
    // Pin both halves of the cross-repo safety reread: approval lookup and
    // unfinished queued-run lookup must both run after the comment-only tick.
    expect(supplements.mock.calls[0]?.[0]).toMatchObject({
      checkApprovals: true,
      checkUnfinished: true,
    });
    const afterDetail = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(url)!,
    );
    expect(afterDetail.kind).toBe('state');
    if (afterDetail.kind === 'state') {
      expect(afterDetail.state.checks).toBe('pending');
      expect(afterDetail.state.awaitingApprovalChecks).toEqual([
        'deploy-preview',
      ]);
      expect(afterDetail.state.evalState?.checksPending).toBe(true);
      expect(afterDetail.state.pending?.map((p) => p.type)).toEqual([
        'checks_awaiting_approval',
      ]);
    }
  });

  it('fails closed with an approval lookup when a github.com view omits cross-repository metadata', async () => {
    const url = prUrl(23);
    const sha = 'c'.repeat(40);
    const view = makeView(23, {
      headSha: sha,
      checks: 'passing',
      isCrossRepository: undefined,
    });
    const viewBatch = vi.fn(
      async () => new Map([[url, { kind: 'ok' as const, view }]]),
    );
    const supplements = vi.fn(
      async (
        _input: unknown,
      ): Promise<FetchGitHubWorkflowRunSupplementsResult> => ({
        kind: 'ok',
        supplements: {
          approvalChecks: [
            {
              name: 'Workflow approval status',
              status: 'action-required',
              placeholder: true,
            },
          ],
          unfinishedChecks: [],
          approvalLookupFailed: true,
          unfinishedLookupFailed: false,
        },
      }),
    );
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>(['checks_awaiting_approval']),
      viewPullRequestsBatch: viewBatch,
      viewWorkflowRunSupplements: supplements,
      now: () => T0_MS,
    };

    await observeWorkspacePrBindings([binding(23)], deps);
    expect(supplements).toHaveBeenCalledTimes(1);
    expect(supplements.mock.calls[0]?.[0]).toMatchObject({
      checkApprovals: true,
      isCrossRepository: true,
      checkUnfinished: false,
    });
    const stored = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(url)!,
    );
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.checks).toBe('pending');
      expect(stored.state.evalState?.checksPending).toBe(true);
      expect(stored.state.pending?.map((p) => p.type) ?? []).toEqual([]);
    }
  });

  it('does not let quiet fingerprint skips consume full-view slots or full-view unprobed targets', async () => {
    const bindings = Array.from({ length: 35 }, (_, i) => binding(i + 1));
    for (let n = 1; n <= 35; n += 1) {
      const identity = prWatchIdentityFromUrl(prUrl(n))!;
      const sha = String(n).padStart(40, 'a');
      const fp = makeFingerprint(n);
      await writePrWatchState(watchDir, identity, {
        pr: identity,
        state: 'open',
        headSha: sha,
        checks: 'passing',
        observedAt: T0,
        evalState: {
          startedAt: T0,
          headSha: sha,
          failedChecks: [],
          passed: true,
          passedChecks: ['ci'],
          checksPending: false,
          checksAwaitedSince: null,
          conflicting: false,
        },
        watchFingerprint: {
          status: fp.status,
          remarks: fp.remarks,
          observedAt: T0,
          inFlight: false,
          remarksComplete: true,
        },
      });
    }

    const viewBatch = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestViewResult>> => {
        const out = new Map<string, FetchGitHubPullRequestViewResult>();
        for (const u of urls) {
          const n = Number(u.split('/').pop());
          out.set(u, {
            kind: 'ok',
            view: makeView(n, { headSha: String(n).padStart(40, 'a') }),
          });
        }
        return out;
      },
    );
    const fpBatch = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestWatchFingerprintResult>> => {
        const out = new Map<
          string,
          FetchGitHubPullRequestWatchFingerprintResult
        >();
        for (const u of urls) {
          const n = Number(u.split('/').pop());
          const base = makeFingerprint(n);
          out.set(u, {
            kind: 'ok',
            fingerprint:
              n > 20
                ? {
                    ...base,
                    status: `OPEN MERGEABLE ${String(n).padStart(40, 'a')} SUCCESS:1  1`,
                  }
                : base,
          });
        }
        return out;
      },
    );
    const commentBatch = vi.fn(
      async (): Promise<
        Map<string, FetchGitHubPullRequestCommentActivityResult>
      > => new Map(),
    );

    const res = await observeWorkspacePrBindings(bindings, {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>(['checks_passed']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      now: () => T0_MS + 60_000,
    });

    expect(res).toEqual({ consumed: 30, observed: 10, failed: 0 });
    expect(viewBatch).toHaveBeenCalledTimes(1);
    expect(viewBatch.mock.calls[0]?.[0]).toEqual(
      Array.from({ length: 10 }, (_, i) => prUrl(i + 21)),
    );
    expect(commentBatch).not.toHaveBeenCalled();
  });

  it('runs comment-only reads when only remarks change and detail-only reads when only status changes (preserving reread clock)', async () => {
    const url = prUrl(7);
    let currentFp = makeFingerprint(7);
    let currentView = makeView(7);
    let currentThreads = 0;

    const viewBatch = vi.fn(
      async () => new Map([[url, { kind: 'ok' as const, view: currentView }]]),
    );
    const commentBatch = vi.fn(
      async () =>
        new Map([
          [
            url,
            {
              kind: 'ok' as const,
              reviewDecision: 'changes_requested' as const,
              unresolvedReviewThreads: currentThreads,
              approvedBy: [],
            },
          ],
        ]),
    );
    const fpBatch = vi.fn(
      async () =>
        new Map([[url, { kind: 'ok' as const, fingerprint: currentFp }]]),
    );

    let clock = T0_MS;
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>(['head_change']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      now: () => clock,
    };

    await observeWorkspacePrBindings([binding(7)], deps);
    viewBatch.mockClear();
    commentBatch.mockClear();

    // Remarks-only change: commentBatch runs, viewBatch is skipped.
    clock += 5 * 60_000;
    currentFp = makeFingerprint(7, { remarks: '2 2026-12-16T00:05:00Z 0  1' });
    currentThreads = 1;
    await observeWorkspacePrBindings([binding(7)], deps);
    expect(viewBatch).not.toHaveBeenCalled();
    expect(commentBatch).toHaveBeenCalledTimes(1);
    const afterComments = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(url)!,
    );
    expect(afterComments.kind).toBe('state');
    const commentsClock =
      afterComments.kind === 'state'
        ? afterComments.state.watchFingerprint?.observedAt
        : undefined;
    expect(commentsClock).toBe(new Date(clock).toISOString());
    expect(
      afterComments.kind === 'state'
        ? afterComments.state.unresolvedReviewThreads
        : undefined,
    ).toBe(1);
    expect(
      afterComments.kind === 'state'
        ? afterComments.state.reviewDecision
        : undefined,
    ).toBe('changes_requested');

    // Status-only change: viewBatch runs, commentBatch is skipped, and reread clock stays at `commentsClock`.
    viewBatch.mockClear();
    commentBatch.mockClear();
    clock += 5 * 60_000;
    const nextSha = 'b'.repeat(40);
    currentView = makeView(7, { headSha: nextSha });
    currentFp = makeFingerprint(7, {
      status: `OPEN MERGEABLE ${nextSha} SUCCESS:1  0`,
      remarks: '2 2026-12-16T00:05:00Z 0  1',
      headSha: nextSha,
    });
    await observeWorkspacePrBindings([binding(7)], deps);
    expect(viewBatch).toHaveBeenCalledTimes(1);
    expect(commentBatch).not.toHaveBeenCalled();
    const afterStatus = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(url)!,
    );
    expect(afterStatus.kind).toBe('state');
    if (afterStatus.kind === 'state') {
      expect(afterStatus.state.watchFingerprint?.observedAt).toBe(
        commentsClock,
      );
      expect(afterStatus.state.pending?.map((p) => p.type)).toEqual([
        'head_change',
      ]);
    }
  });

  it('falls back cleanly to full views when fingerprint returns unsupported (older GHES)', async () => {
    const url = prUrl(8, 'ghe.example.com');
    const viewBatch = vi.fn(
      async () =>
        new Map([
          [
            url,
            {
              kind: 'ok' as const,
              view: makeView(8, { url }),
            },
          ],
        ]),
    );
    const fpBatch = vi.fn(
      async () =>
        new Map<string, FetchGitHubPullRequestWatchFingerprintResult>([
          [url, { kind: 'unsupported', message: 'older GHES schema' }],
        ]),
    );

    const res = await observeWorkspacePrBindings(
      [binding(8, 'ghe.example.com')],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['ghe.example.com']),
        events: new Set<PrTransitionType>(['ci_failure']),
        viewPullRequestsBatch: viewBatch,
        viewWatchFingerprintsBatch: fpBatch,
        now: () => T0_MS,
      },
    );
    expect(res).toEqual({ consumed: 1, observed: 1, failed: 0 });
    expect(viewBatch).toHaveBeenCalledTimes(1);
  });

  it('merges cross-repo approval supplements into checks_awaiting_approval without firing ci_failure, and skips supplements on steady green same-repo PRs', async () => {
    const url = prUrl(11);
    const sha = 'd'.repeat(40);
    let view = makeView(11, {
      headSha: sha,
      checks: 'pending',
      isCrossRepository: true,
      headRepositoryOwner: 'contributor',
      checkEntries: [{ name: 'lint', status: 'pending' }],
    });
    const viewBatch = vi.fn(
      async () => new Map([[url, { kind: 'ok' as const, view }]]),
    );
    const supplements = vi.fn(
      async (): Promise<FetchGitHubWorkflowRunSupplementsResult> => ({
        kind: 'ok',
        supplements: {
          approvalChecks: [],
          unfinishedChecks: [],
          approvalLookupFailed: false,
          unfinishedLookupFailed: false,
        },
      }),
    );

    let clock = T0_MS;
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>([
        'ci_failure',
        'checks_awaiting_approval',
        'checks_passed',
      ]),
      viewPullRequestsBatch: viewBatch,
      viewWorkflowRunSupplements: supplements,
      now: () => clock,
    };

    // Baseline tick.
    await observeWorkspacePrBindings([binding(11)], deps);

    // Tick 2: GraphQL shows lint green, REST supplement reports approval-gated CI run.
    clock += 60_000;
    view = makeView(11, {
      headSha: sha,
      checks: 'passing',
      isCrossRepository: true,
      headRepositoryOwner: 'contributor',
      checkEntries: [{ name: 'lint', status: 'success' }],
    });
    supplements.mockResolvedValueOnce({
      kind: 'ok',
      supplements: {
        approvalChecks: [
          {
            name: 'CI',
            status: 'action-required',
            url: 'https://github.com/o/r/actions/runs/555',
          },
        ],
        unfinishedChecks: [],
        approvalLookupFailed: false,
        unfinishedLookupFailed: false,
      },
    });
    await observeWorkspacePrBindings([binding(11)], deps);
    const stored = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(url)!,
    );
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.checks).toBe('pending');
      expect(stored.state.awaitingApprovalChecks).toEqual(['CI']);
      expect(stored.state.pending?.map((p) => p.type)).toEqual([
        'checks_awaiting_approval',
      ]);
      // Round-trip through strict store parser must succeed.
      expect(parsePrWatchState(stored.state)).not.toBeNull();
    }

    // Same-repo steady green PR does not spend any REST supplement call.
    const greenUrl = prUrl(12);
    const greenSha = 'e'.repeat(40);
    let greenView = makeView(12, {
      headSha: greenSha,
      checks: 'passing',
      isCrossRepository: false,
    });
    const greenViewBatch = vi.fn(
      async () =>
        new Map([[greenUrl, { kind: 'ok' as const, view: greenView }]]),
    );
    const steadySupplements = vi.fn(
      async (
        _input: unknown,
      ): Promise<FetchGitHubWorkflowRunSupplementsResult> => ({
        kind: 'ok',
        supplements: {
          approvalChecks: [],
          unfinishedChecks: [],
          approvalLookupFailed: false,
          unfinishedLookupFailed: false,
        },
      }),
    );
    const sameRepoDeps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>(['no_checks']),
      viewPullRequestsBatch: greenViewBatch,
      viewWorkflowRunSupplements: steadySupplements,
      now: () => clock,
    };
    await observeWorkspacePrBindings([binding(12)], sameRepoDeps);
    expect(steadySupplements).not.toHaveBeenCalled();

    // Moving headSha on that same-repo PR inside 30m still queries unfinished runs.
    clock += 60_000;
    greenView = makeView(12, {
      headSha: 'f'.repeat(40),
      checks: 'passing',
      isCrossRepository: false,
    });
    await observeWorkspacePrBindings([binding(12)], sameRepoDeps);
    expect(steadySupplements).toHaveBeenCalledTimes(1);
    expect(steadySupplements.mock.calls[0]?.[0]).toMatchObject({
      checkApprovals: false,
      checkUnfinished: true,
    });

    // Unfinished-run lookup failure on `checks: 'none'` fails closed via placeholder.
    clock += 60_000;
    greenView = makeView(12, {
      headSha: '9'.repeat(40),
      checks: 'none',
      checkEntries: [],
      isCrossRepository: false,
    });
    steadySupplements.mockResolvedValue({
      kind: 'ok',
      supplements: {
        approvalChecks: [],
        unfinishedChecks: [
          { name: 'Workflow run status', status: 'pending', placeholder: true },
        ],
        approvalLookupFailed: false,
        unfinishedLookupFailed: true,
      },
    });
    await observeWorkspacePrBindings([binding(12)], sameRepoDeps);
    clock += 16 * 60_000;
    await observeWorkspacePrBindings([binding(12)], sameRepoDeps);
    const failedState = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(greenUrl)!,
    );
    expect(failedState.kind).toBe('state');
    if (failedState.kind === 'state') {
      expect(failedState.state.checks).toBe('pending');
      expect(failedState.state.evalState?.checksPending).toBe(true);
      expect(failedState.state.pending ?? []).toEqual([]);
    }
  });

  it('ignores evaluator transitions and preserves evalState for partial listing observations', () => {
    const identity = prWatchIdentityFromUrl(prUrl(1))!;
    const sha = 'a'.repeat(40);
    const evalState = {
      startedAt: T0,
      headSha: sha,
      failedChecks: [],
      passed: false,
      passedChecks: [],
      checksPending: true,
      checksAwaitedSince: T0,
      conflicting: false,
    };
    const previous: PrWatchState = {
      pr: identity,
      state: 'open',
      observedAt: T0,
      headSha: sha,
      checks: 'none',
      evalState,
      endedWatch: evalState,
    };
    const result = detectPrTransitions(
      identity,
      previous,
      { state: 'open', headSha: sha, checks: 'none', partial: true },
      new Date(T0_MS + PR_WATCH_NO_CHECKS_MS * 2).toISOString(),
      new Set<PrTransitionType>(['no_checks', 'checks_passed']),
    );
    expect(result.transitions).toEqual([]);
    expect(result.state.evalState).toEqual(evalState);
    expect(result.state.endedWatch).toEqual(evalState);
  });

  it('emits localized summaries for checks_passed, checks_awaiting_approval, no_checks, and merge_queue_removed and suppresses informational events in AutofixCentralDriver', async () => {
    const id = { host: 'github.com', repo: 'o/r', number: 20 };
    const allEvents = new Set<PrTransitionType>([
      'checks_passed',
      'checks_awaiting_approval',
      'no_checks',
      'merge_queue_removed',
    ]);
    const base = detectPrTransitions(
      id,
      undefined,
      {
        state: 'open',
        headSha: 'a'.repeat(40),
        checks: 'none',
        checkEntries: [],
        mergeQueueRemoval: null,
        checksAlwaysReport: true,
      },
      T0,
      allEvents,
      'zh',
    ).state;

    const after15m = detectPrTransitions(
      id,
      base,
      {
        state: 'open',
        headSha: 'a'.repeat(40),
        checks: 'none',
        checkEntries: [],
        mergeQueueRemoval: {
          id: 'MQ_99',
          removedAt: '2026-12-16T00:10:00.000Z',
          reason: 'CHECKS_FAILED',
        },
        checksAlwaysReport: true,
      },
      new Date(T0_MS + PR_WATCH_NO_CHECKS_MS).toISOString(),
      allEvents,
      'zh',
    );
    expect(after15m.transitions.map((t) => t.type)).toEqual([
      'no_checks',
      'merge_queue_removed',
    ]);
    expect(after15m.transitions[0]?.summary).toContain('15 分钟');
    expect(after15m.transitions[1]?.summary).toContain('合并队列');

    // Reopening a closed PR on the same head re-seeds checksAwaitedSince so no_checks fires again after 15m.
    const emptyObs = {
      headSha: 'a'.repeat(40),
      checks: 'none' as const,
      checkEntries: [],
      checksAlwaysReport: true,
    };
    const closed = detectPrTransitions(
      id,
      base,
      { ...emptyObs, state: 'closed' },
      '2026-12-16T00:01:00.000Z',
      allEvents,
    ).state;
    const reopenAt = '2026-12-16T00:02:00.000Z';
    const reopened = detectPrTransitions(
      id,
      closed,
      { ...emptyObs, state: 'open' },
      reopenAt,
      allEvents,
    ).state;
    expect(closed.endedWatch?.checksAwaitedSince).toBeNull();
    expect(reopened.evalState?.checksAwaitedSince).toBe(reopenAt);
    expect(
      detectPrTransitions(
        id,
        reopened,
        { ...emptyObs, state: 'open' },
        '2026-12-16T00:17:00.000Z',
        allEvents,
      ).transitions.map((t) => t.type),
    ).toEqual(['no_checks']);

    // AutofixCentralDriver suppresses informational transitions and only dispatches merge_queue_removed.
    const gate = new AutofixConcurrencyGate({ maxConcurrentRounds: 2 });
    const submitted: string[] = [];
    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      gate,
      resolveWorkspaceRuntime: () => ({
        kind: 'refused',
        code: 'workspace_draining',
        message: 'draining',
      }),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: vi.fn(async () => ({
        kind: 'accepted' as const,
        deduplicated: false,
      })),
    });
    const origSubmit = driver.submitEvent.bind(driver);
    vi.spyOn(driver, 'submitEvent').mockImplementation((ev) => {
      submitted.push(ev.reason);
      return origSubmit(ev);
    });

    const outcome = await driver.handlePrWatchState({
      state: after15m.state,
      recipient: {
        sessionId: 's-20',
        workspaceCwd: '/ws',
        url: prUrl(20),
      },
      pending: [
        {
          type: 'checks_awaiting_approval',
          key: 'k-approval',
          summary: 'workflow awaiting approval: CI',
          detectedAt: T0,
        },
        {
          type: 'checks_passed',
          key: 'k-passed',
          summary: 'required checks passed (2)',
          detectedAt: T0,
        },
        {
          type: 'no_checks',
          key: 'k-nochecks',
          summary: 'no checks reported after 15 minutes',
          detectedAt: T0,
        },
        {
          type: 'merge_queue_removed',
          key: 'k-mq',
          summary: 'removed from merge queue',
          detectedAt: T0,
        },
      ],
    });
    expect(outcome.suppressedPendingKeys).toEqual(
      new Set(['k-approval', 'k-passed', 'k-nochecks']),
    );
    expect(outcome.deferredPendingKeys).toEqual(new Set(['k-mq']));
    expect(submitted).toEqual(['merge_queue_removed']);
    gate.dispose();
  });

  it('marks remarksComplete=true when no comment fetcher is wired and keeps linked PRs on full view when remarks change', async () => {
    const url = prUrl(30);
    let currentFp = makeFingerprint(30);
    const viewBatch = vi.fn(
      async () => new Map([[url, { kind: 'ok' as const, view: makeView(30) }]]),
    );
    const fpBatch = vi.fn(
      async () =>
        new Map([[url, { kind: 'ok' as const, fingerprint: currentFp }]]),
    );

    let clock = T0_MS;
    await observeWorkspacePrBindings([binding(30)], {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: viewBatch,
      viewWatchFingerprintsBatch: fpBatch,
      now: () => clock,
    });
    const stored = await readPrWatchState(
      watchDir,
      prWatchIdentityFromUrl(url)!,
    );
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.watchFingerprint?.remarksComplete).toBe(true);
    }

    // Second tick (no comment fetcher): quiet PR skips cleanly.
    viewBatch.mockClear();
    clock += 5 * 60_000;
    const quiet = await observeWorkspacePrBindings([binding(30)], {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: viewBatch,
      viewWatchFingerprintsBatch: fpBatch,
      now: () => clock,
    });
    expect(quiet).toEqual({ consumed: 1, observed: 0, failed: 0 });
    expect(viewBatch).not.toHaveBeenCalled();

    // Linked PR with remarks change still runs full view so linked.apply fires.
    const apply = vi.fn(async () => {});
    const commentBatch = vi.fn(
      async () =>
        new Map([
          [
            url,
            { kind: 'ok' as const, unresolvedReviewThreads: 1, approvedBy: [] },
          ],
        ]),
    );
    clock += 5 * 60_000;
    currentFp = makeFingerprint(30, { remarks: '2 2026-12-16T00:10:00Z 0  1' });
    await observeWorkspacePrBindings([binding(30)], {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      linked: {
        urls: new Set([url]),
        keys: new Set(['github.com/o/r#30']),
        apply,
      },
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      now: () => clock,
    });
    expect(viewBatch).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('forces a detail observation for a native watch even when its fingerprint is unchanged', async () => {
    const url = prUrl(31);
    const nativeKey = 'github.com/o/r#31';
    const viewBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([[url, { kind: 'ok' as const, view: makeView(31) }]]),
    );
    const commentBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [
            url,
            { kind: 'ok' as const, unresolvedReviewThreads: 0, approvedBy: [] },
          ],
        ]),
    );
    const fpBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [url, { kind: 'ok' as const, fingerprint: makeFingerprint(31) }],
        ]),
    );
    const onAutofixObservation = vi.fn().mockResolvedValue(undefined);
    let clock = T0_MS;
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      nativeKeys: new Set([nativeKey]),
      onAutofixObservation,
      now: () => clock,
    };

    await observeWorkspacePrBindings([binding(31)], deps);
    expect(onAutofixObservation).toHaveBeenCalledTimes(1);
    onAutofixObservation.mockClear();
    viewBatch.mockClear();
    commentBatch.mockClear();
    fpBatch.mockClear();
    clock += 5 * 60_000;

    await observeWorkspacePrBindings([binding(31)], deps);
    expect(fpBatch).toHaveBeenCalledTimes(1);
    expect(viewBatch).toHaveBeenCalledTimes(1);
    expect(commentBatch).not.toHaveBeenCalled();
    expect(onAutofixObservation).toHaveBeenCalledTimes(1);
  });

  it('keeps observing a native-owned PR even after a sibling workspace viewed it this tick', async () => {
    const url = prUrl(32);
    const nativeKey = 'github.com/o/r#32';
    const viewBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([[url, { kind: 'ok' as const, view: makeView(32) }]]),
    );
    const commentBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [
            url,
            { kind: 'ok' as const, unresolvedReviewThreads: 0, approvedBy: [] },
          ],
        ]),
    );
    const fpBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [url, { kind: 'ok' as const, fingerprint: makeFingerprint(32) }],
        ]),
    );
    const onAutofixObservation = vi.fn().mockResolvedValue(undefined);
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      nativeKeys: new Set([nativeKey]),
      onAutofixObservation,
      now: () => T0_MS,
    };

    const viewedThisTick = new Set([nativeKey]);
    await observeWorkspacePrBindings([binding(32)], deps, { viewedThisTick });
    expect(onAutofixObservation).toHaveBeenCalledTimes(1);
  });
});
