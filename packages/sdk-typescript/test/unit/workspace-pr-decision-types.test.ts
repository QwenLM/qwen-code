/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
  isDaemonGitHubPrDecisionResponse,
} from '../../src/daemon/workspace-pr-decision-types.js';

function validCheckItem(): Record<string, unknown> {
  return {
    name: 'test',
    status: 'passing',
    conclusion: 'SUCCESS',
    workflowName: 'CI',
    detailsUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/123/job/456',
    runId: '123',
    jobId: '456',
    isRerunnableActionsRun: true,
  };
}

function validChecks(): Record<string, unknown> {
  return {
    items: [validCheckItem()],
    overall: 'passing',
    passingCount: 1,
    failingCount: 0,
    pendingCount: 0,
    skippedCount: 0,
    totalCount: 1,
  };
}

function validComment(): Record<string, unknown> {
  return {
    id: 'IC_1',
    kind: 'issue_comment',
    author: 'octocat',
    createdAt: '2026-12-17T00:00:00Z',
    updatedAt: '2026-12-17T00:30:00Z',
    bodyExcerpt: 'Looks good',
    url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
  };
}

function validVerification(): Record<string, unknown> {
  return {
    status: 'passed',
    reason: 'merge_ready',
    headSha: 'a'.repeat(40),
    assertionsPassed: 8,
    assertionsFailed: 0,
    assertionsTotal: 8,
    updatedAt: '2026-12-17T00:00:00Z',
    commentId: 'IC_verify',
    isStale: false,
    url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
    body: 'Sandboxed verification passed.',
  };
}

function validDecision(): Record<string, unknown> {
  return {
    viewerPermission: 'write',
    viewerLogin: 'wenshao',
    viewerCanMergeAsAdmin: false,
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    title: 'Add PR decision console',
    state: 'open',
    isDraft: false,
    author: 'octocat',
    headSha: 'a'.repeat(40),
    headRefName: 'feat/pr-decision',
    baseRefName: 'main',
    isCrossRepository: false,
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
    labels: [{ name: 'enhancement', color: '0e8a16' }],
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    checks: validChecks(),
    reviewDecision: 'review_required',
    approvedBy: ['alice'],
    approvedByTotal: 1,
    blockingReviews: [
      {
        id: '21',
        author: 'carol',
        submittedAt: '2026-12-17T09:00:00Z',
        commitSha: 'a'.repeat(40),
        bodyExcerpt: 'please split this',
      },
    ],
    unresolvedReviewThreads: 1,
    unresolvedReviewThreadsTruncated: true,
    bodyExcerpt: 'Implements the decision read model.',
    bodyTruncated: false,
    recentComments: [validComment()],
  };
}

function validResponse(): Record<string, unknown> {
  return {
    v: 1,
    workspaceCwd: '/work/repo',
    fetchedAt: 1_800_000_000_000,
    decision: validDecision(),
  };
}

function withDecision(patch: Record<string, unknown>): Record<string, unknown> {
  return { ...validResponse(), decision: { ...validDecision(), ...patch } };
}

function withChecks(patch: Record<string, unknown>): Record<string, unknown> {
  return withDecision({ checks: { ...validChecks(), ...patch } });
}

function withCheckItem(
  patch: Record<string, unknown>,
): Record<string, unknown> {
  return withChecks({
    items: [{ ...validCheckItem(), ...patch }],
  });
}

function withComment(patch: Record<string, unknown>): Record<string, unknown> {
  return withDecision({
    recentComments: [{ ...validComment(), ...patch }],
  });
}

describe('workspace pr decision wire types', () => {
  it('exports the capability name', () => {
    expect(WORKSPACE_GITHUB_PR_DECISION_CAPABILITY).toBe(
      'workspace_github_pr_decision',
    );
  });

  it('accepts a complete response and optional-field variants', () => {
    expect(isDaemonGitHubPrDecisionResponse(validResponse())).toBe(true);

    expect(
      isDaemonGitHubPrDecisionResponse({
        ...validResponse(),
        automationReports: [
          {
            id: 'rule:verify',
            name: 'Verification',
            source: 'bot_comment',
            status: 'passed',
            verdict: 'merge-ready',
            isStale: false,
          },
        ],
        automationReportsError: 'report failed',
      }),
    ).toBe(true);

    expect(
      isDaemonGitHubPrDecisionResponse(
        withDecision({ verification: validVerification() }),
      ),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDecisionResponse(
        withDecision({
          verification: {
            status: 'running',
            updatedAt: '2026-12-17T00:00:00Z',
            isStale: false,
          },
        }),
      ),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDecisionResponse(
        withDecision({
          verification: {
            ...validVerification(),
            reason: undefined,
            assertionsPassed: undefined,
            assertionsFailed: undefined,
            assertionsTotal: undefined,
            commentId: undefined,
            url: undefined,
            body: undefined,
            bodyTruncated: true,
          },
        }),
      ),
    ).toBe(true);

    expect(
      isDaemonGitHubPrDecisionResponse(
        withDecision({
          viewerLogin: undefined,
          viewerCanMergeAsAdmin: undefined,
          headSha: undefined,
          headRefName: undefined,
          baseRefName: undefined,
          isCrossRepository: undefined,
          additions: undefined,
          deletions: undefined,
          changedFiles: undefined,
          createdAt: undefined,
          updatedAt: undefined,
          mergeable: 'unknown',
          mergeStateStatus: 'unknown',
          autoMergeRequest: {
            enabledAt: '2026-12-17T01:02:03Z',
            mergeMethod: 'squash',
            enabledBy: 'maintainer',
          },
          reviewDecision: null,
          labels: [],
          approvedBy: [],
          blockingReviews: [],
          unresolvedReviewThreadsTruncated: undefined,
          bodyExcerpt: undefined,
          bodyTruncated: undefined,
          recentComments: [],
        }),
      ),
    ).toBe(true);

    expect(
      isDaemonGitHubPrDecisionResponse(
        withDecision({ state: 'draft', isDraft: true }),
      ),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDecisionResponse(
        withDecision({ state: 'merged', mergeable: 'conflicting' }),
      ),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDecisionResponse(
        withDecision({ reviewDecision: undefined }),
      ),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDecisionResponse(withChecks({ truncated: true })),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDecisionResponse(
        withCheckItem({
          status: 'skipped',
          conclusion: undefined,
          workflowName: undefined,
          detailsUrl: undefined,
          runId: undefined,
          jobId: undefined,
          isRerunnableActionsRun: false,
        }),
      ),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDecisionResponse(
        withComment({
          kind: 'review',
          state: 'APPROVED',
          updatedAt: undefined,
          url: undefined,
        }),
      ),
    ).toBe(true);
  });

  it('rejects malformed response envelopes', () => {
    const base = validResponse();
    const invalid: unknown[] = [
      null,
      undefined,
      'response',
      [],
      {},
      1,
      { ...base, v: 2 },
      { ...base, v: '1' },
      { ...base, workspaceCwd: 42 },
      { ...base, workspaceCwd: undefined },
      { ...base, fetchedAt: undefined },
      { ...base, fetchedAt: 'now' },
      { ...base, fetchedAt: Number.NaN },
      { ...base, fetchedAt: Number.POSITIVE_INFINITY },
      { ...base, fetchedAt: -1 },
      { ...base, decision: null },
      { ...base, decision: [] },
      { ...base, decision: undefined },
      { ...base, automationReports: 'not-an-array' },
      { ...base, automationReports: {} },
      { ...base, automationReports: [{ bad: true }] },
      { ...base, automationReportsError: 500 },
    ];
    for (const sample of invalid) {
      expect(isDaemonGitHubPrDecisionResponse(sample)).toBe(false);
    }
  });

  it('rejects invalid decision identity, permission, and merge-gate fields', () => {
    const invalidDecisions: unknown[] = [
      withDecision({ viewerPermission: 'owner' }),
      withDecision({ viewerPermission: undefined }),
      withDecision({ viewerLogin: 42 }),
      withDecision({ viewerCanMergeAsAdmin: 'yes' }),
      withDecision({ number: 0 }),
      withDecision({ number: 1.5 }),
      withDecision({ number: '42' }),
      withDecision({ url: 42 }),
      withDecision({ title: undefined }),
      withDecision({ state: 'CLOSED' }),
      withDecision({ isDraft: 'false' }),
      withDecision({ author: undefined }),
      withDecision({ headSha: 123 }),
      withDecision({ headRefName: null }),
      withDecision({ baseRefName: [] }),
      withDecision({ defaultBranch: 42 }),
      withDecision({ isCrossRepository: 'false' }),
      withDecision({ additions: -1 }),
      withDecision({ deletions: 1.5 }),
      withDecision({ changedFiles: '3' }),
      withDecision({ createdAt: 1 }),
      withDecision({ updatedAt: null }),
      withDecision({ labels: 'enhancement' }),
      withDecision({ labels: [{ name: 'ok', color: 1 }] }),
      withDecision({ labels: [{ color: 'ffffff' }] }),
      withDecision({ mergeable: 'ok' }),
      withDecision({ mergeStateStatus: 'broken' }),
      withDecision({ allowedMergeMethods: 'squash' }),
      withDecision({ allowedMergeMethods: ['fast-forward'] }),
      withDecision({ autoMergeAllowed: 'true' }),
      withDecision({ autoMergeRequest: undefined }),
      withDecision({ autoMergeRequest: { mergeMethod: 'fast-forward' } }),
      withDecision({ autoMergeRequest: { enabledAt: 1 } }),
      withDecision({ autoMergeRequest: { enabledBy: 1 } }),
      withDecision({ reviewDecision: 'needs-work' }),
    ];
    for (const sample of invalidDecisions) {
      expect(isDaemonGitHubPrDecisionResponse(sample)).toBe(false);
    }
  });

  it('rejects invalid review, check, and comment collections', () => {
    const invalid: unknown[] = [
      withDecision({ checks: undefined }),
      withDecision({ checks: { ...validChecks(), overall: 'success' } }),
      withChecks({ passingCount: -1 }),
      withChecks({ failingCount: 0.5 }),
      withChecks({ pendingCount: '0' }),
      withChecks({ skippedCount: undefined }),
      withChecks({ totalCount: -1 }),
      withChecks({ truncated: 'yes' }),
      withChecks({ items: 'none' }),
      withChecks({ items: [null] }),
      withCheckItem({ name: undefined }),
      withCheckItem({ status: 'ok' }),
      withCheckItem({ conclusion: 1 }),
      withCheckItem({ workflowName: 1 }),
      withCheckItem({ detailsUrl: 1 }),
      withCheckItem({ runId: 123 }),
      withCheckItem({ jobId: 456 }),
      withCheckItem({ isRerunnableActionsRun: 'true' }),
      withDecision({ approvedBy: [1] }),
      withDecision({ approvedBy: 'alice' }),
      withDecision({ approvedByTotal: -1 }),
      withDecision({ approvedByTotal: '1' }),
      withDecision({ blockingReviews: 'none' }),
      withDecision({
        blockingReviews: [{ id: 21, author: 'a', submittedAt: 'x' }],
      }),
      withDecision({
        blockingReviews: [
          {
            id: '21',
            author: 'carol',
            submittedAt: '2026-12-17T09:00:00Z',
            commitSha: 42,
          },
        ],
      }),
      withDecision({ unresolvedReviewThreads: -1 }),
      withDecision({ unresolvedReviewThreads: 1.5 }),
      withDecision({ unresolvedReviewThreads: '1' }),
      withDecision({ unresolvedReviewThreadsTruncated: 'true' }),
      withDecision({ bodyExcerpt: 1 }),
      withDecision({ bodyTruncated: 'no' }),
      withDecision({ recentComments: 'none' }),
      withDecision({ recentComments: [null] }),
      withComment({ kind: 'commit' }),
      withComment({ id: 1 }),
      withComment({ author: undefined }),
      withComment({ createdAt: undefined }),
      withComment({ updatedAt: 1 }),
      withComment({ state: 1 }),
      withComment({ bodyExcerpt: undefined }),
      withComment({ url: 1 }),
    ];
    for (const sample of invalid) {
      expect(isDaemonGitHubPrDecisionResponse(sample)).toBe(false);
    }
  });

  it('rejects malformed verification payloads', () => {
    const base = validVerification();
    const invalid: unknown[] = [
      withDecision({ verification: 'passed' }),
      withDecision({ verification: { ...base, status: 'ok' } }),
      withDecision({ verification: { ...base, reason: 'done' } }),
      withDecision({ verification: { ...base, headSha: 'xyz' } }),
      withDecision({ verification: { ...base, headSha: 123 } }),
      withDecision({ verification: { ...base, assertionsPassed: undefined } }),
      withDecision({
        verification: { ...base, assertionsFailed: 2, assertionsTotal: 9 },
      }),
      withDecision({ verification: { ...base, assertionsPassed: -1 } }),
      withDecision({ verification: { ...base, assertionsTotal: 100_001 } }),
      withDecision({ verification: { ...base, updatedAt: 1 } }),
      withDecision({ verification: { ...base, commentId: '' } }),
      withDecision({ verification: { ...base, commentId: 'x'.repeat(257) } }),
      withDecision({ verification: { ...base, isStale: undefined } }),
      withDecision({ verification: { ...base, isStale: 'false' } }),
      withDecision({ verification: { ...base, url: 1 } }),
      withDecision({ verification: { ...base, body: 1 } }),
      withDecision({ verification: { ...base, bodyTruncated: 'yes' } }),
    ];
    for (const sample of invalid) {
      expect(isDaemonGitHubPrDecisionResponse(sample)).toBe(false);
    }
  });
});
