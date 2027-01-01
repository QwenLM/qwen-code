/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  parseGhPrView,
  type FetchGitHubActionsJobFailureResult,
  type FetchGitHubPullRequestCommentActivityResult,
  type FetchGitHubPullRequestViewResult,
  type FetchGitHubPullRequestWatchFingerprintResult,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { InboxEvents } from '../inbox/events.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import {
  observeWorkspacePrBindings,
  prWatchIdentityFromUrl,
} from './pr-watch-observation.js';
import {
  readPrWatchState,
  writePrWatchState,
  type PrWatchState,
} from './pr-watch-store.js';

const HEAD = 'a'.repeat(40);
const T0 = '2026-12-16T00:00:00.000Z';
const T0_MS = Date.parse(T0);
const INTERVAL = 5 * 60_000;
const URL = 'https://github.com/o/r/pull/42';
const IDENTITY = prWatchIdentityFromUrl(URL)!;

const BINDING: SessionPrBindingSummary = {
  sessionId: 's-42',
  workspaceCwd: '/ws',
  updatedAt: T0,
  prs: [{ number: 42, url: URL, role: 'fix' }],
};

function fingerprint() {
  return {
    state: 'open' as const,
    headSha: HEAD,
    status: 'OPEN MERGEABLE aaaa SUCCESS:1  0',
    remarks: '1  0  0',
    inFlight: false,
  };
}

describe('pr-watch attention wiring and quiet renewal', () => {
  let watchDir: string;
  let locks: PathMutexRegistry;

  beforeEach(() => {
    watchDir = mkdtempSync(path.join(tmpdir(), 'pr-watch-attn-renew-'));
    locks = new PathMutexRegistry();
  });

  afterEach(() => {
    rmSync(watchDir, { recursive: true, force: true });
  });

  it('persists review attention from the tick wiring and its interval', async () => {
    const fpBatch = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestWatchFingerprintResult>> =>
        new Map(
          urls.map((url) => [
            url,
            { kind: 'ok' as const, fingerprint: fingerprint() },
          ]),
        ),
    );
    const comments = vi.fn(
      async (): Promise<FetchGitHubPullRequestCommentActivityResult> => ({
        kind: 'ok',
        unresolvedReviewThreads: 0,
        reviewDecision: 'changes_requested',
        attentionReview: {
          headSha: HEAD,
          requestKey: 'r1',
          targetsCurrentHead: true,
          noThreads: true,
        },
      }),
    );
    const view = vi.fn(
      async (url: string): Promise<FetchGitHubPullRequestViewResult> => ({
        kind: 'ok',
        view: {
          url,
          title: 'PR',
          headSha: HEAD,
          state: 'open',
          mergeable: 'mergeable',
          checks: 'passing',
          reviewDecision: 'changes_requested',
          failingChecks: [],
          pendingChecks: [],
        },
      }),
    );
    await observeWorkspacePrBindings(
      [BINDING],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewWatchFingerprintsBatch: fpBatch,
        viewPullRequest: view,
        viewCommentActivity: comments,
        now: () => T0_MS,
      },
      { intervalMs: INTERVAL },
    );
    const read = await readPrWatchState(watchDir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind !== 'state') throw new Error('expected state');
    expect(read.state.inboxAttention).toMatchObject({
      headSha: HEAD,
      observedAt: T0,
      validUntil: new Date(T0_MS + 2 * INTERVAL).toISOString(),
      complete: true,
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'action',
          evidence: 'changes_requested',
        },
      ],
    });
  });

  it('reuses waiting attention on a detail-only tick with an unchanged remarks fingerprint', async () => {
    const fp = fingerprint();
    const state: PrWatchState = {
      pr: IDENTITY,
      state: 'open',
      headSha: HEAD,
      observedAt: T0,
      detailObservedAt: T0,
      commentsObservedAt: T0,
      checks: 'pending',
      reviewDecision: 'changes_requested',
      mergeableObserved: 'mergeable',
      mergeStateStatus: 'blocked',
      watchFingerprint: {
        status: 'stale-status',
        remarks: fp.remarks,
        observedAt: T0,
        inFlight: false,
        remarksComplete: true,
      },
      evalState: {
        startedAt: T0,
        headSha: HEAD,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        checksPending: true,
        checksAwaitedSince: T0,
        conflicting: false,
      },
      inboxAttention: {
        headSha: HEAD,
        observedAt: T0,
        validUntil: new Date(T0_MS + 2 * INTERVAL).toISOString(),
        complete: true,
        reasons: [
          {
            kind: 'review',
            key: 'r1',
            state: 'waiting',
            evidence: 'rerequested',
          },
        ],
      },
    };
    await writePrWatchState(watchDir, IDENTITY, state);
    const comments = vi.fn();
    const view = vi.fn(async (url: string) => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'PR',
        headSha: HEAD,
        state: 'open' as const,
        mergeable: 'mergeable' as const,
        mergeStateStatus: 'blocked' as const,
        checks: 'pending' as const,
        reviewDecision: 'changes_requested' as const,
        failingChecks: [],
        pendingChecks: ['CI'],
      },
    }));
    const later = T0_MS + INTERVAL;
    const result = await observeWorkspacePrBindings(
      [BINDING],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewWatchFingerprintsBatch: async () =>
          new Map([[URL, { kind: 'ok' as const, fingerprint: fp }]]),
        viewPullRequest: view,
        viewCommentActivity: comments,
        now: () => later,
      },
      { intervalMs: INTERVAL },
    );
    expect(result).toMatchObject({ observed: 1, failed: 0 });
    expect(view).toHaveBeenCalledTimes(1);
    expect(comments).not.toHaveBeenCalled();
    const read = await readPrWatchState(watchDir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind !== 'state') throw new Error('expected state');
    expect(read.state.commentsObservedAt).toBe(T0);
    expect(read.state.watchFingerprint?.observedAt).toBe(T0);
    expect(read.state.inboxAttention).toMatchObject({
      complete: true,
      validUntil: new Date(later + 2 * INTERVAL).toISOString(),
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'waiting',
          evidence: 'rerequested',
        },
      ],
    });
  });

  it('persists review attention from a comment-only tick', async () => {
    const fp = fingerprint();
    const state: PrWatchState = {
      pr: IDENTITY,
      state: 'open',
      headSha: HEAD,
      observedAt: T0,
      headObservedAt: T0,
      detailObservedAt: T0,
      commentsObservedAt: T0,
      checks: 'passing',
      reviewDecision: 'changes_requested',
      mergeableObserved: 'mergeable',
      mergeStateStatus: 'clean',
      watchFingerprint: {
        status: fp.status,
        remarks: 'old-remarks',
        observedAt: T0,
        inFlight: false,
        remarksComplete: true,
      },
      evalState: {
        startedAt: T0,
        headSha: HEAD,
        failedChecks: [],
        passed: true,
        passedChecks: ['ci'],
        checksPending: false,
        checksAwaitedSince: null,
        conflicting: false,
      },
      inboxAttention: {
        headSha: HEAD,
        observedAt: T0,
        validUntil: new Date(T0_MS + 2 * INTERVAL).toISOString(),
        complete: false,
        reasons: [
          {
            kind: 'review',
            key: 'r1',
            state: 'unknown',
            evidence: 'prior_review',
          },
        ],
      },
    };
    await writePrWatchState(watchDir, IDENTITY, state);
    const view = vi.fn();
    const comments = vi.fn(
      async (): Promise<FetchGitHubPullRequestCommentActivityResult> => ({
        kind: 'ok',
        unresolvedReviewThreads: 0,
        reviewDecision: 'changes_requested',
        attentionReview: {
          headSha: HEAD,
          requestKey: 'r1',
          targetsCurrentHead: false,
          noThreads: true,
          rerequestedAt: T0_MS + 60_000,
        },
      }),
    );
    const later = T0_MS + INTERVAL;
    const newerFp = { ...fp, remarks: 'remarks-v2' };
    const result = await observeWorkspacePrBindings(
      [BINDING],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewWatchFingerprintsBatch: async () =>
          new Map([[URL, { kind: 'ok' as const, fingerprint: newerFp }]]),
        viewPullRequest: view,
        viewCommentActivity: comments,
        now: () => later,
      },
      { intervalMs: INTERVAL },
    );
    expect(result).toMatchObject({ observed: 1, failed: 0 });
    expect(view).not.toHaveBeenCalled();
    expect(comments).toHaveBeenCalledTimes(1);
    const read = await readPrWatchState(watchDir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind !== 'state') throw new Error('expected state');
    expect(read.state.commentsObservedAt).toBe(new Date(later).toISOString());
    expect(read.state.watchFingerprint?.remarks).toBe('remarks-v2');
    expect(read.state.inboxAttention).toMatchObject({
      complete: true,
      validUntil: new Date(later + 2 * INTERVAL).toISOString(),
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'waiting',
          evidence: 'rerequested',
        },
      ],
    });
  });

  it('bounds re-review confirmation by the view-response baseline for a new head', async () => {
    const headA = 'a'.repeat(40);
    const headB = 'b'.repeat(40);
    const dateAt = (time: string) => `2026-12-28T${time}.000Z`;
    const runScenario = async (
      name: string,
      requestAt: string,
    ): Promise<PrWatchState> => {
      const dir = path.join(watchDir, name);
      mkdirSync(dir, { recursive: true });
      await writePrWatchState(dir, IDENTITY, {
        pr: IDENTITY,
        state: 'open',
        headSha: headA,
        observedAt: dateAt('04:30:00'),
        headObservedAt: dateAt('04:30:00'),
        detailObservedAt: dateAt('04:30:00'),
        commentsObservedAt: dateAt('04:30:00'),
        checks: 'pending',
        mergeableObserved: 'mergeable',
        mergeStateStatus: 'blocked',
        reviewDecision: 'changes_requested',
        inboxAttention: {
          headSha: headA,
          observedAt: dateAt('04:30:00'),
          validUntil: dateAt('04:40:00'),
          complete: true,
          reasons: [
            {
              kind: 'review',
              key: 'r1',
              state: 'action',
              evidence: 'changes_requested',
            },
          ],
        },
      });
      let nowMs = Date.parse(dateAt('04:35:00'));
      let viewCalls = 0;
      let commentCalls = 0;
      const deps = {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (url: string) => {
          viewCalls += 1;
          if (viewCalls === 1) nowMs = Date.parse(dateAt('04:35:03'));
          return {
            kind: 'ok' as const,
            view: {
              url,
              title: 'PR',
              headSha: headB,
              state: 'open' as const,
              mergeable: 'mergeable' as const,
              mergeStateStatus: 'blocked' as const,
              checks: 'pending' as const,
              reviewDecision: 'changes_requested' as const,
              failingChecks: [],
              pendingChecks: ['re-review'],
            },
          };
        },
        viewCommentActivity:
          async (): Promise<FetchGitHubPullRequestCommentActivityResult> => {
            commentCalls += 1;
            return {
              kind: 'ok',
              unresolvedReviewThreads: 0,
              reviewDecision: 'changes_requested',
              attentionReview: {
                headSha: headB,
                requestKey: 'r1',
                targetsCurrentHead: false,
                noThreads: true,
                ...(commentCalls > 1
                  ? {
                      rerequestedAt: Date.parse(dateAt(requestAt)),
                      reviewerRerequests: [Date.parse(dateAt(requestAt))],
                    }
                  : {}),
              },
            };
          },
        now: () => nowMs,
      };
      await observeWorkspacePrBindings([BINDING], deps, {
        intervalMs: INTERVAL,
      });
      const firstRead = await readPrWatchState(dir, IDENTITY);
      if (firstRead.kind !== 'state') throw new Error('expected state');
      expect(firstRead.state.observedAt).toBe(dateAt('04:35:00'));
      expect(firstRead.state.headObservedAt).toBe(dateAt('04:35:03'));
      expect(firstRead.state.inboxAttention).toMatchObject({
        complete: false,
        reasons: [{ state: 'unknown', evidence: 'head_updated' }],
      });
      nowMs = Date.parse(dateAt('04:40:00'));
      await observeWorkspacePrBindings([BINDING], deps, {
        intervalMs: INTERVAL,
      });
      const secondRead = await readPrWatchState(dir, IDENTITY);
      if (secondRead.kind !== 'state') throw new Error('expected state');
      return secondRead.state;
    };

    const beforeRequest = await runScenario('before', '04:35:01');
    expect(beforeRequest.inboxAttention).toMatchObject({
      complete: false,
      reasons: [{ state: 'unknown', evidence: 'head_updated' }],
    });
    const afterRequest = await runScenario('after', '04:35:06');
    expect(afterRequest.inboxAttention).toMatchObject({
      complete: true,
      reasons: [{ state: 'waiting', evidence: 'rerequested' }],
    });

    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse(dateAt('04:40:00')));
    try {
      const visible = new Set(['a']);
      const rowFor = (state: PrWatchState) => {
        const events = new InboxEvents();
        const info: SessionPrInfo = {
          url: URL,
          number: 42,
          state: 'open',
          activity: {
            observedAt: state.observedAt ?? dateAt('04:40:00'),
            commentsObservedAt: state.commentsObservedAt,
            headSha: state.headSha,
            checks: state.checks,
            mergeStateStatus: state.mergeStateStatus,
            reviewDecision: state.reviewDecision,
            inboxAttention: state.inboxAttention,
          },
        };
        events.prs('a', 's', [info]);
        return events.current(visible, events.highWater);
      };
      expect(rowFor(beforeRequest).map((row) => row.kind)).toEqual([
        'pr_attention',
      ]);
      expect(rowFor(afterRequest)).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('preserves the first observation time of each head across polls and resets on head change', async () => {
    const viewFor = (headSha: string): FetchGitHubPullRequestViewResult => ({
      kind: 'ok',
      view: parseGhPrView(
        JSON.stringify({
          url: URL,
          title: 'PR',
          headRefOid: headSha,
          mergeable: 'MERGEABLE',
          state: 'OPEN',
          reviewDecision: 'APPROVED',
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              workflowName: 'CI',
              name: 'Unit',
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
              detailsUrl: 'https://github.com/o/r/actions/runs/9001/job/101',
            },
          ],
        }),
      ),
    });
    let currentHead = HEAD;
    let nowMs = T0_MS;
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: async () => viewFor(currentHead),
      viewCommentActivity:
        async (): Promise<FetchGitHubPullRequestCommentActivityResult> => ({
          kind: 'ok',
          unresolvedReviewThreads: 0,
          reviewDecision: 'approved',
          attentionReview: {
            headSha: currentHead,
            noThreads: true,
            noRequests: true,
          },
        }),
      now: () => nowMs,
    };
    const readHeadObservedAt = async () => {
      const read = await readPrWatchState(watchDir, IDENTITY);
      if (read.kind !== 'state') throw new Error('expected state');
      return read.state.headObservedAt;
    };
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    expect(await readHeadObservedAt()).toBe(T0);
    nowMs = T0_MS + INTERVAL;
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    expect(await readHeadObservedAt()).toBe(T0);
    const nextHead = 'b'.repeat(40);
    currentHead = nextHead;
    nowMs = T0_MS + 2 * INTERVAL;
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    expect(await readHeadObservedAt()).toBe(new Date(nowMs).toISOString());
  });

  it('rotates attention CI identity when a replacement Actions run fails on the same head', async () => {
    const viewFor = (
      runId: number,
      jobId: number,
      conclusion: 'SUCCESS' | 'FAILURE',
    ): FetchGitHubPullRequestViewResult => ({
      kind: 'ok',
      view: parseGhPrView(
        JSON.stringify({
          url: URL,
          title: 'PR',
          headRefOid: HEAD,
          mergeable: 'MERGEABLE',
          state: 'OPEN',
          reviewDecision: 'APPROVED',
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              workflowName: 'CI',
              name: 'Unit',
              status: 'COMPLETED',
              conclusion,
              detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/${jobId}`,
            },
          ],
        }),
      ),
    });
    const actionsLookup = vi.fn(
      async (): Promise<FetchGitHubActionsJobFailureResult> => ({
        kind: 'ok',
        failure: {
          headSha: HEAD,
          runId: 9001,
          runAttempt: 1,
          workflowName: 'CI',
          checkName: 'Unit',
        },
      }),
    );
    let nextView = viewFor(9001, 101, 'SUCCESS');
    let nowMs = T0_MS;
    const deps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: async () => nextView,
      viewCommentActivity:
        async (): Promise<FetchGitHubPullRequestCommentActivityResult> => ({
          kind: 'ok',
          unresolvedReviewThreads: 0,
          reviewDecision: 'approved',
          attentionReview: {
            headSha: HEAD,
            noThreads: true,
            noRequests: true,
          },
        }),
      viewActionsJobFailure: actionsLookup,
      now: () => nowMs,
    };
    const storedCiKey = async () => {
      const read = await readPrWatchState(watchDir, IDENTITY);
      if (read.kind !== 'state') throw new Error('expected state');
      return read.state.inboxAttention?.reasons.find(
        (reason) => reason.kind === 'ci',
      )?.key;
    };
    const events = new InboxEvents();
    const visible = new Set(['a']);
    const feedEvents = async () => {
      const read = await readPrWatchState(watchDir, IDENTITY);
      if (read.kind !== 'state') throw new Error('expected state');
      const state = read.state;
      const info: SessionPrInfo = {
        url: URL,
        number: 42,
        state: 'open',
        activity: {
          observedAt: state.observedAt ?? T0,
          headSha: state.headSha,
          checks: state.checks,
          failingChecks: state.failingChecks,
          failingChecksTotal: state.failingChecksTotal,
          inboxAttention: state.inboxAttention,
        },
      };
      events.prs('a', 's', [info]);
      return events.current(visible, events.highWater)[0]!;
    };
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    nextView = viewFor(9001, 202, 'FAILURE');
    nowMs = T0_MS + 60_000;
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    expect(actionsLookup).toHaveBeenCalledTimes(1);
    expect(await storedCiKey()).toBe('ci:9001:job:202');
    const firstFailure = await feedEvents();
    nowMs = T0_MS + 120_000;
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    expect(actionsLookup).toHaveBeenCalledTimes(1);
    expect(await storedCiKey()).toBe('ci:9001:job:202');
    const repeatedFailure = await feedEvents();
    expect(repeatedFailure.version).toBe(firstFailure.version);
    expect(events.fingerprintOf(repeatedFailure.id)).toBe(
      events.fingerprintOf(firstFailure.id),
    );
    nextView = viewFor(9001, 303, 'FAILURE');
    nowMs = T0_MS + 180_000;
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    expect(actionsLookup).toHaveBeenCalledTimes(1);
    expect(await storedCiKey()).toBe('ci:9001:job:303');
    const jobChangedFailure = await feedEvents();
    expect(jobChangedFailure.version).not.toBe(repeatedFailure.version);
    nowMs = T0_MS + 240_000;
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    expect(actionsLookup).toHaveBeenCalledTimes(1);
    expect(await storedCiKey()).toBe('ci:9001:job:303');
    const repeatedJobChange = await feedEvents();
    expect(repeatedJobChange.version).toBe(jobChangedFailure.version);
    nextView = viewFor(9002, 303, 'FAILURE');
    nowMs = T0_MS + 300_000;
    await observeWorkspacePrBindings([BINDING], deps, {
      intervalMs: INTERVAL,
    });
    expect(actionsLookup).toHaveBeenCalledTimes(1);
    expect(await storedCiKey()).toBe('ci:9002:job:303');
    const replacedFailure = await feedEvents();
    expect(replacedFailure.version).not.toBe(jobChangedFailure.version);
  });

  it('renews a complete waiting summary on a fingerprint-matched quiet tick without queries', async () => {
    const fp = fingerprint();
    const state: PrWatchState = {
      pr: IDENTITY,
      state: 'open',
      headSha: HEAD,
      observedAt: T0,
      detailObservedAt: T0,
      commentsObservedAt: T0,
      checks: 'passing',
      reviewDecision: 'changes_requested',
      mergeableObserved: 'mergeable',
      mergeStateStatus: 'clean',
      watchFingerprint: {
        status: fp.status,
        remarks: fp.remarks,
        observedAt: T0,
        inFlight: false,
        remarksComplete: true,
      },
      evalState: {
        startedAt: T0,
        headSha: HEAD,
        failedChecks: [],
        passed: true,
        passedChecks: ['ci'],
        checksPending: false,
        checksAwaitedSince: null,
        conflicting: false,
      },
      inboxAttention: {
        headSha: HEAD,
        observedAt: T0,
        validUntil: new Date(T0_MS + 2 * INTERVAL).toISOString(),
        complete: true,
        reasons: [
          {
            kind: 'review',
            key: 'r1',
            state: 'waiting',
            evidence: 'rerequested',
          },
        ],
      },
    };
    await writePrWatchState(watchDir, IDENTITY, state);
    const view = vi.fn();
    const comments = vi.fn();
    const later = T0_MS + INTERVAL;
    const result = await observeWorkspacePrBindings(
      [BINDING],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewWatchFingerprintsBatch: async () =>
          new Map([[URL, { kind: 'ok' as const, fingerprint: fp }]]),
        viewPullRequest: view,
        viewCommentActivity: comments,
        now: () => later,
      },
      { intervalMs: INTERVAL },
    );
    expect(result).toMatchObject({ observed: 0, failed: 0 });
    expect(view).not.toHaveBeenCalled();
    expect(comments).not.toHaveBeenCalled();
    const read = await readPrWatchState(watchDir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind !== 'state') throw new Error('expected state');
    expect(read.state.inboxAttention).toMatchObject({
      observedAt: new Date(later).toISOString(),
      validUntil: new Date(later + 2 * INTERVAL).toISOString(),
      complete: true,
      reasons: [{ state: 'waiting' }],
    });
    expect(read.state.watchFingerprint?.observedAt).toBe(T0);
  });
});
