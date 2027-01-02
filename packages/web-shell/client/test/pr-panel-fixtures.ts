/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonGitHubPrDecision,
  DaemonGitHubPrDecisionResponse,
  DaemonGitHubPullRequestFiles,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type {
  PrDiscussionData,
  PrDiscussionResponse,
} from '../components/pr-panel/pr-discussion-types.js';
import type {
  PrFileDiffData,
  PrFileDiffResponse,
} from '../components/pr-panel/pr-file-diff-types.js';

export const SAMPLE_NOW_SECONDS = 1_800_000_000;
export const SAMPLE_PR_URL = 'https://github.com/org/repo/pull/108';
export const SAMPLE_HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const isoAgo = (sec: number) =>
  new Date((SAMPLE_NOW_SECONDS - sec) * 1000).toISOString();

export function makeStackedPrSessions(): DaemonSessionSummary[] {
  const stack = [
    [101, 'feat/parent', 'main'],
    [108, 'feat/child', 'feat/parent'],
    [109, 'feat/next', 'feat/child'],
  ] as const;
  return stack.map(
    ([number, headRefName, baseRefName]) =>
      ({
        sessionId: `session-${number}`,
        workspaceCwd: '/repo',
        prs: [
          {
            number,
            url: `https://github.com/org/repo/pull/${number}`,
            state: 'open',
            headRefName,
            baseRefName,
          },
        ],
      }) as DaemonSessionSummary,
  );
}

export function makePromotionPrSessions(
  branch = 'stable',
): DaemonSessionSummary[] {
  const rows = [
    ['s-promotion', 101, 'merged', branch, 'production'],
    ['s-displayed', 108, 'open', 'feat/child', branch],
  ] as const;
  return rows.map(
    ([sessionId, number, state, headRefName, baseRefName]) =>
      ({
        sessionId,
        workspaceCwd: '/repo',
        prs: [
          {
            number,
            url:
              number === 108
                ? SAMPLE_PR_URL
                : `https://github.com/org/repo/pull/${number}`,
            state,
            headRefName,
            baseRefName,
          },
        ],
      }) as DaemonSessionSummary,
  );
}

const sampleDecision = (
  o: Partial<DaemonGitHubPrDecision> = {},
): DaemonGitHubPrDecision => ({
  viewerPermission: 'maintain',
  viewerLogin: 'maintainer-a',
  viewerCanMergeAsAdmin: false,
  number: 108,
  url: SAMPLE_PR_URL,
  title: 'feat(web-shell): right-panel PR view',
  state: 'open',
  isDraft: false,
  author: 'octocat',
  headSha: SAMPLE_HEAD_SHA,
  headRefName: 'feat/pr-panel',
  baseRefName: 'main',
  isCrossRepository: false,
  additions: 162,
  deletions: 41,
  changedFiles: 4,
  updatedAt: isoAgo(300),
  labels: [{ name: 'enhancement', color: 'a2eeef' }],
  mergeable: 'mergeable',
  mergeStateStatus: 'clean',
  allowedMergeMethods: ['squash', 'merge'],
  autoMergeAllowed: true,
  autoMergeRequest: null,
  checks: {
    items: [
      {
        name: 'unit-tests',
        status: 'failing',
        conclusion: 'FAILURE',
        workflowName: 'CI',
        detailsUrl: 'https://github.com/org/repo/actions/runs/901/job/11',
        runId: '901',
        jobId: '11',
        isRerunnableActionsRun: true,
      },
      {
        name: 'lint',
        status: 'passing',
        conclusion: 'SUCCESS',
        workflowName: 'CI',
        detailsUrl: 'javascript:alert(1)',
        isRerunnableActionsRun: false,
      },
    ],
    overall: 'failing',
    passingCount: 1,
    failingCount: 1,
    pendingCount: 0,
    skippedCount: 0,
    totalCount: 2,
  },
  reviewDecision: 'changes_requested',
  approvedBy: ['alice'],
  approvedByTotal: 1,
  blockingReviews: [
    {
      id: '7001',
      author: 'bob',
      submittedAt: '2026-12-17T01:00:00Z',
      bodyExcerpt: 'Add a test',
    },
  ],
  unresolvedReviewThreads: 1,
  bodyExcerpt: 'Summary excerpt from decision.',
  recentComments: [
    {
      id: 'IC_FALLBACK',
      kind: 'issue_comment',
      author: 'bob',
      createdAt: isoAgo(180),
      bodyExcerpt: 'Fallback recent comment.',
    },
  ],
  ...o,
});

export const makeSampleDecisionResponse = (
  o: Partial<DaemonGitHubPrDecisionResponse> = {},
  d: Partial<DaemonGitHubPrDecision> = {},
): DaemonGitHubPrDecisionResponse => ({
  v: 1,
  workspaceCwd: '/repo',
  fetchedAt: SAMPLE_NOW_SECONDS * 1000,
  decision: sampleDecision(d),
  automationReports: [
    {
      id: 'rule:verifier',
      name: 'Sandbox Verifier',
      source: 'bot_comment',
      status: 'stale',
      rawStatus: 'passed',
      verdict: 'merge-ready',
      summary: 'All behavioral checks passed on previous commit.',
      findings: { critical: 0, suggestion: 2 },
      headSha: '1111222233334444',
      currentHeadSha: SAMPLE_HEAD_SHA,
      isStale: true,
      url: `${SAMPLE_PR_URL}#issuecomment-500`,
      body: 'Detailed **report** body.',
    },
  ],
  ...o,
});

export const makeSampleFilesPayload = (
  o: Partial<DaemonGitHubPullRequestFiles> = {},
): DaemonGitHubPullRequestFiles => ({
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  files: [
    { path: 'packages/web-shell/new-file.ts', additions: 120, deletions: 0 },
    { path: 'packages/web-shell/modified.ts', additions: 42, deletions: 6 },
    { path: 'packages/web-shell/deleted.ts', additions: 0, deletions: 35 },
  ],
  hiddenCount: 0,
  additions: 162,
  deletions: 41,
  headSha: SAMPLE_HEAD_SHA,
  ...o,
});

export const makeSampleDiscussion = (
  o: Partial<PrDiscussionData> = {},
): PrDiscussionData => ({
  number: 108,
  url: SAMPLE_PR_URL,
  title: 'feat(web-shell): right-panel PR view',
  author: 'octocat',
  createdAt: isoAgo(3600),
  updatedAt: isoAgo(600),
  headSha: SAMPLE_HEAD_SHA,
  body: 'Full S2 **markdown** body.',
  comments: [
    {
      id: 'IC_NEW',
      kind: 'issue_comment',
      author: 'alice',
      createdAt: isoAgo(600),
      body: 'Newest S2 comment.',
      url: `${SAMPLE_PR_URL}#issuecomment-200`,
    },
  ],
  commentsHasMore: true,
  commentsBeforeCursor: 'cursor-1',
  reviewThreads: [],
  ...o,
});

export const makeSampleDiscussionResponse = (
  o: Partial<PrDiscussionData> = {},
): PrDiscussionResponse => ({
  v: 1,
  workspaceCwd: '/repo',
  fetchedAt: SAMPLE_NOW_SECONDS * 1000,
  discussion: makeSampleDiscussion(o),
});

export const makeSampleFileDiffResponse = (
  fileOverrides: Partial<PrFileDiffData> = {},
  envelopeOverrides: Partial<PrFileDiffResponse> = {},
): PrFileDiffResponse => ({
  v: 1,
  workspaceCwd: '/repo',
  prNumber: 108,
  headSha: SAMPLE_HEAD_SHA,
  fetchedAt: SAMPLE_NOW_SECONDS * 1000,
  file: {
    path: 'packages/web-shell/modified.ts',
    status: 'modified',
    additions: 2,
    deletions: 1,
    changes: 3,
    patch: [
      '@@ -10,4 +10,5 @@ export function demo() {',
      ' const keep = true;',
      '-const oldValue = 1;',
      '+const newValue = 2;',
      '+export const extra = 3;',
    ].join('\n'),
    blobUrl: `https://github.com/org/repo/blob/${SAMPLE_HEAD_SHA}/packages%2Fweb-shell%2Fmodified.ts`,
    ...fileOverrides,
  },
  ...envelopeOverrides,
});

export function setControlValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
