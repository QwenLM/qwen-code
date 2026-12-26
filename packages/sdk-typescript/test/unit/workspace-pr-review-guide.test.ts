/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import * as Public from '../../src/index.js';
import * as DaemonPublic from '../../src/daemon/index.js';
import {
  SERVE_CAPABILITY_REGISTRY,
  WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY,
  fetchWorkspaceGitHubPrReviewGuide,
  generateWorkspaceGitHubPrReviewGuide,
  isDaemonGitHubPrReviewGuideResponse,
  type DaemonGitHubPrReviewGuideResponse,
} from '../../src/daemon/index.js';

const HEAD_SHA = 'a'.repeat(40);

const SAMPLE_RESPONSE: DaemonGitHubPrReviewGuideResponse = {
  v: 1,
  workspaceCwd: '/repo',
  status: 'ready',
  stale: false,
  cached: true,
  inFlight: false,
  currentHeadSha: HEAD_SHA,
  guide: {
    headSha: HEAD_SHA,
    generatedAt: '2026-12-22T12:00:00.000Z',
    model: 'qwen3-coder',
    summary: 'Adds on-demand PR review guide.',
    stops: [
      {
        id: 'core-schema',
        title: 'Core schema',
        summary: 'Defines normalized guide types.',
        files: [
          {
            path: 'packages/core/src/utils/github-pr-review-guide.ts',
            status: 'added',
            additions: 120,
            deletions: 0,
            note: 'Schema and normalization',
          },
        ],
        changes: ['Add normalized schema'],
        lookClosely: {
          kind: 'contract',
          note: 'Ensure 100% file coverage fallback never drops files.',
        },
        questions: ['Are mechanical lockfiles excluded from diff excerpts?'],
      },
    ],
    mechanicalFiles: [
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 20,
        deletions: 10,
        reason: 'lockfile',
      },
    ],
    totalFiles: 2,
  },
};

describe('workspace-pr-review-guide SDK', () => {
  it('exports review guide contracts from both the root and daemon SDK entries', () => {
    expect(Public.WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY).toBe(
      'workspace_github_pr_review_guide',
    );
    expect(DaemonPublic.WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY).toBe(
      'workspace_github_pr_review_guide',
    );
    expect(Public.fetchWorkspaceGitHubPrReviewGuide).toBe(
      DaemonPublic.fetchWorkspaceGitHubPrReviewGuide,
    );
    expect(Public.generateWorkspaceGitHubPrReviewGuide).toBe(
      DaemonPublic.generateWorkspaceGitHubPrReviewGuide,
    );
    expect(Public.isDaemonGitHubPrReviewGuide).toBe(
      DaemonPublic.isDaemonGitHubPrReviewGuide,
    );
    expect(Public.isDaemonGitHubPrReviewGuideResponse).toBe(
      DaemonPublic.isDaemonGitHubPrReviewGuideResponse,
    );
  });

  it('registers workspace_github_pr_review_guide capability in v1', () => {
    expect(WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY).toBe(
      'workspace_github_pr_review_guide',
    );
    expect(SERVE_CAPABILITY_REGISTRY.workspace_github_pr_review_guide).toEqual({
      since: 'v1',
    });
  });

  it('validates ready, stale, empty, and malformed responses', () => {
    expect(isDaemonGitHubPrReviewGuideResponse(SAMPLE_RESPONSE)).toBe(true);
    expect(
      isDaemonGitHubPrReviewGuideResponse({
        v: 1,
        workspaceCwd: '/repo',
        status: 'empty',
        stale: false,
        cached: false,
        inFlight: false,
        guide: null,
      }),
    ).toBe(true);
    // status === 'ready' with guide: null is rejected, and status === 'empty' with a guide is rejected.
    expect(
      isDaemonGitHubPrReviewGuideResponse({
        v: 1,
        workspaceCwd: '/repo',
        status: 'ready',
        stale: false,
        cached: false,
        inFlight: false,
        guide: null,
      }),
    ).toBe(false);
    expect(
      isDaemonGitHubPrReviewGuideResponse({
        ...SAMPLE_RESPONSE,
        status: 'empty',
      }),
    ).toBe(false);
    // invalid lookClosely kind is rejected.
    expect(
      isDaemonGitHubPrReviewGuideResponse({
        ...SAMPLE_RESPONSE,
        guide: {
          ...SAMPLE_RESPONSE.guide!,
          stops: [
            {
              ...SAMPLE_RESPONSE.guide!.stops[0]!,
              lookClosely: { kind: 'invalid', note: 'x' },
            },
          ],
        },
      }),
    ).toBe(false);
  });

  it('calls GET and POST review-guide routes with encoded selector and query params', async () => {
    const workspaceJsonRequest = vi.fn().mockResolvedValue(SAMPLE_RESPONSE);
    const client = { workspaceJsonRequest };

    const fetched = await fetchWorkspaceGitHubPrReviewGuide(
      client,
      '/my/workspace',
      42,
      { repo: 'org/repo', headSha: HEAD_SHA },
    );
    expect(fetched).toEqual(SAMPLE_RESPONSE);
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/my/workspace'),
      `/github/prs/42/review-guide?repo=org%2Frepo&headSha=${HEAD_SHA}`,
      'GET /workspaces/:workspace/github/prs/:number/review-guide',
      expect.objectContaining({ mode: 'rest' }),
    );

    const generated = await generateWorkspaceGitHubPrReviewGuide(
      client,
      '/my/workspace',
      42,
      { repo: 'org/repo', force: true },
    );
    expect(generated).toEqual(SAMPLE_RESPONSE);
    expect(workspaceJsonRequest).toHaveBeenLastCalledWith(
      encodeURIComponent('/my/workspace'),
      '/github/prs/42/review-guide?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/review-guide',
      expect.objectContaining({
        method: 'POST',
        body: { force: true },
        mode: 'rest',
      }),
    );
  });

  it('rejects non-positive PR numbers and malformed daemon payloads', async () => {
    const workspaceJsonRequest = vi.fn().mockResolvedValue({ bad: true });
    await expect(
      fetchWorkspaceGitHubPrReviewGuide({ workspaceJsonRequest }, '/repo', 0),
    ).rejects.toThrow('PR number must be a positive integer');
    await expect(
      fetchWorkspaceGitHubPrReviewGuide({ workspaceJsonRequest }, '/repo', 42),
    ).rejects.toThrow('Daemon returned an invalid PR review guide response');
  });
});
