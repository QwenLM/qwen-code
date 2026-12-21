/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  changeWorkspaceGitHubPrState,
  disableWorkspaceGitHubPrAutoMerge,
  dismissWorkspaceGitHubPrReview,
  enableWorkspaceGitHubPrAutoMerge,
  fetchWorkspaceGitHubPrDecision,
  getWorkspaceGitHubPrMergeInfo,
  listWorkspaceGitHubPrBlockingReviews,
  mergeWorkspaceGitHubPr,
  rerunWorkspaceGitHubPrFailedChecks,
  submitWorkspaceGitHubPrReview,
  updateWorkspaceGitHubPrBranch,
  updateWorkspaceGitHubPrLabels,
} from '../../src/daemon/workspace-pr-decision.js';

const HEAD_SHA = 'a'.repeat(40);

function makeClient(response: unknown) {
  return {
    workspaceJsonRequest: vi.fn().mockResolvedValue(response),
  };
}

describe('workspace-pr-decision SDK helpers', () => {
  it('fetches PR decision with refresh/selector query params and validates PR number', async () => {
    const client = makeClient({
      v: 1,
      workspaceCwd: '/repo',
      fetchedAt: 1_700_000_000_000,
      decision: {
        viewerPermission: 'maintain',
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        title: 'Fix bug',
        state: 'open',
        isDraft: false,
        author: 'alice',
        headSha: HEAD_SHA,
        labels: [],
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        checks: {
          items: [],
          overall: 'passing',
          passingCount: 1,
          failingCount: 0,
          pendingCount: 0,
          skippedCount: 0,
          totalCount: 1,
        },
        approvedBy: ['bob'],
        approvedByTotal: 1,
        blockingReviews: [],
        unresolvedReviewThreads: 0,
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha: HEAD_SHA,
          assertionsPassed: 4,
          assertionsFailed: 0,
          assertionsTotal: 4,
          updatedAt: '2026-12-17T00:00:00Z',
          commentId: 'IC_verify',
          isStale: false,
          url: 'https://github.com/org/repo/pull/42#issuecomment-1',
          body: 'Verified.',
        },
        verificationWindowTruncated: true,
        recentComments: [],
      },
      automationReports: [
        {
          id: 'rule:bot',
          name: 'Bot Check',
          source: 'bot_comment',
          status: 'passed',
          verdict: 'merge-ready',
          isStale: false,
        },
      ],
    });

    const result = await fetchWorkspaceGitHubPrDecision(
      client,
      '/tmp/org/my repo',
      42,
      {
        refresh: true,
        repo: 'org/repo',
      },
    );
    expect(result.decision.number).toBe(42);
    expect(result.decision.verification).toMatchObject({
      status: 'passed',
      reason: 'merge_ready',
      headSha: HEAD_SHA,
      assertionsTotal: 4,
      isStale: false,
    });
    expect(result.decision.verificationWindowTruncated).toBe(true);
    expect(result.automationReports).toHaveLength(1);
    expect(client.workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Ftmp%2Forg%2Fmy%20repo',
      '/github/prs/42/decision?refresh=1&repo=org%2Frepo',
      'GET /workspaces/:workspace/github/prs/:number/decision',
      { mode: 'rest', conditionalGet: true, timeoutMs: 200_000 },
    );

    await expect(
      fetchWorkspaceGitHubPrDecision(client, 'primary', 99),
    ).rejects.toThrow('invalid PR decision response');

    const invalidVerificationClient = makeClient({
      v: 1,
      workspaceCwd: '/repo',
      fetchedAt: 1_700_000_000_000,
      decision: {
        viewerPermission: 'maintain',
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        title: 'Fix bug',
        state: 'open',
        isDraft: false,
        author: 'alice',
        headSha: HEAD_SHA,
        labels: [],
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        checks: {
          items: [],
          overall: 'passing',
          passingCount: 1,
          failingCount: 0,
          pendingCount: 0,
          skippedCount: 0,
          totalCount: 1,
        },
        approvedBy: ['bob'],
        approvedByTotal: 1,
        blockingReviews: [],
        unresolvedReviewThreads: 0,
        verification: {
          status: 'passed',
          updatedAt: '2026-12-17T00:00:00Z',
          isStale: 'no',
        },
        recentComments: [],
      },
    });
    await expect(
      fetchWorkspaceGitHubPrDecision(invalidVerificationClient, 'primary', 42),
    ).rejects.toThrow('invalid PR decision response');

    const invalidTruncatedFlagClient = makeClient({
      v: 1,
      workspaceCwd: '/repo',
      fetchedAt: 1_700_000_000_000,
      decision: {
        viewerPermission: 'maintain',
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        title: 'Fix bug',
        state: 'open',
        isDraft: false,
        author: 'alice',
        headSha: HEAD_SHA,
        labels: [],
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        checks: {
          items: [],
          overall: 'passing',
          passingCount: 1,
          failingCount: 0,
          pendingCount: 0,
          skippedCount: 0,
          totalCount: 1,
        },
        approvedBy: ['bob'],
        approvedByTotal: 1,
        blockingReviews: [],
        unresolvedReviewThreads: 0,
        verificationWindowTruncated: 'yes',
        recentComments: [],
      },
    });
    await expect(
      fetchWorkspaceGitHubPrDecision(invalidTruncatedFlagClient, 'primary', 42),
    ).rejects.toThrow('invalid PR decision response');
  });

  it('calls review, state, labels, and rerun-failed-checks endpoints with strict validation', async () => {
    const reviewClient = makeClient({
      reviewed: true,
      reviewId: '123',
      state: 'APPROVED',
      commitSha: HEAD_SHA,
    });
    const review = await submitWorkspaceGitHubPrReview(
      reviewClient,
      'primary',
      42,
      { event: 'APPROVE', expectedHeadSha: HEAD_SHA, body: 'LGTM' },
    );
    expect(review.reviewed).toBe(true);
    expect(reviewClient.workspaceJsonRequest).toHaveBeenCalledWith(
      'primary',
      '/github/prs/42/review',
      'POST /workspaces/:workspace/github/prs/:number/review',
      expect.objectContaining({
        method: 'POST',
        body: { event: 'APPROVE', expectedHeadSha: HEAD_SHA, body: 'LGTM' },
      }),
    );

    const stateClient = makeClient({
      action: 'draft',
      state: 'draft',
      isDraft: true,
    });
    const stateRes = await changeWorkspaceGitHubPrState(
      stateClient,
      'primary',
      42,
      { action: 'draft' },
    );
    expect(stateRes.isDraft).toBe(true);

    const labelsClient = makeClient({
      added: ['bug'],
      removed: [],
      currentLabels: ['bug'],
    });
    const labelsRes = await updateWorkspaceGitHubPrLabels(
      labelsClient,
      'primary',
      42,
      { add: ['bug'] },
    );
    expect(labelsRes.added).toEqual(['bug']);
    expect(labelsClient.workspaceJsonRequest).toHaveBeenCalledWith(
      'primary',
      '/github/prs/42/labels',
      'POST /workspaces/:workspace/github/prs/:number/labels',
      expect.objectContaining({ method: 'POST', timeoutMs: 90_000 }),
    );

    const rerunClient = makeClient({
      headSha: HEAD_SHA,
      rerunRunIds: ['1001'],
      skippedRunIds: [],
      failedRuns: [],
    });
    const rerunRes = await rerunWorkspaceGitHubPrFailedChecks(
      rerunClient,
      'primary',
      42,
      { expectedHeadSha: HEAD_SHA },
    );
    expect(rerunRes.rerunRunIds).toEqual(['1001']);
  });

  it('calls workspace merge, auto-merge, update-branch, blocking-reviews, and dismiss endpoints', async () => {
    const mergeInfoClient = makeClient({
      state: 'open',
      isDraft: false,
      headSha: HEAD_SHA,
      allowedMergeMethods: ['squash'],
      autoMergeAllowed: true,
      autoMergeRequest: null,
    });
    expect(
      (await getWorkspaceGitHubPrMergeInfo(mergeInfoClient, 'primary', 42))
        .allowedMergeMethods,
    ).toEqual(['squash']);

    const mergeClient = makeClient({
      merged: true,
      method: 'squash',
      message: 'Merged',
    });
    expect(
      (
        await mergeWorkspaceGitHubPr(mergeClient, 'primary', 42, {
          method: 'squash',
          expectedHeadSha: HEAD_SHA,
        })
      ).merged,
    ).toBe(true);

    const enableAutoClient = makeClient({
      autoMergeEnabled: true,
      method: 'squash',
    });
    expect(
      (
        await enableWorkspaceGitHubPrAutoMerge(
          enableAutoClient,
          'primary',
          42,
          { method: 'squash', expectedHeadSha: HEAD_SHA },
        )
      ).autoMergeEnabled,
    ).toBe(true);

    const disableAutoClient = makeClient({ autoMergeDisabled: true });
    expect(
      (
        await disableWorkspaceGitHubPrAutoMerge(
          disableAutoClient,
          'primary',
          42,
        )
      ).autoMergeDisabled,
    ).toBe(true);

    const updateClient = makeClient({ updated: true, message: 'Updated' });
    expect(
      (
        await updateWorkspaceGitHubPrBranch(updateClient, 'primary', 42, {
          expectedHeadSha: HEAD_SHA,
        })
      ).updated,
    ).toBe(true);

    const blockingClient = makeClient({
      state: 'open',
      reviews: [
        {
          id: '9001',
          author: 'carol',
          submittedAt: '2026-12-17T00:00:00Z',
        },
      ],
    });
    expect(
      (
        await listWorkspaceGitHubPrBlockingReviews(
          blockingClient,
          'primary',
          42,
        )
      ).reviews,
    ).toHaveLength(1);

    const dismissClient = makeClient({ dismissed: true, reviewId: '9001' });
    expect(
      (
        await dismissWorkspaceGitHubPrReview(
          dismissClient,
          'primary',
          42,
          '9001',
          { message: 'Addressed' },
        )
      ).dismissed,
    ).toBe(true);

    await expect(
      dismissWorkspaceGitHubPrReview(dismissClient, 'primary', 42, 'bad-id', {
        message: 'Addressed',
      }),
    ).rejects.toThrow('positive numeric');
  });
});
