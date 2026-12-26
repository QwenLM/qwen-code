/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { FetchGitHubPullRequestFilesResult } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { FetchGitHubPullRequestViewedFilesResult } from '@qwen-code/qwen-code-core/utils/github-pr-viewed-files.js';
export const VIEWED_TEST_HEAD_SHA = 'a'.repeat(40);
export function singleFileFilesResult(
  prUrl: string,
  additions = 2,
  deletions = 0,
): FetchGitHubPullRequestFilesResult {
  return {
    kind: 'ok',
    files: {
      files: [{ path: 'src/a.ts', additions, deletions }],
      hiddenCount: 0,
      additions,
      deletions,
      headSha: VIEWED_TEST_HEAD_SHA,
      prUrl,
    },
  };
}
export function viewedFilesResult(
  prNodeId: string,
  url: string,
  headSha = VIEWED_TEST_HEAD_SHA,
  viewedState: 'VIEWED' | 'DISMISSED' | 'UNVIEWED' = 'UNVIEWED',
): FetchGitHubPullRequestViewedFilesResult {
  return {
    kind: 'ok',
    snapshot: {
      prNodeId,
      url,
      headSha,
      files: [{ path: 'src/a.ts', viewedState }],
      truncated: false,
    },
  };
}
