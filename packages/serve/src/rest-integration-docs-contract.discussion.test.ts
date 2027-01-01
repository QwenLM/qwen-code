/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  GITHUB_PR_VERIFICATION_REASONS,
  GITHUB_PR_VERIFICATION_STATUSES,
  type GitHubPrRecentComment,
  type GitHubPrThreadComment,
  type GitHubPrUnresolvedThread,
  type GitHubPrVerificationReport,
  type GitHubPullRequestDiscussionSummary,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion-summary.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const OPENAPI_PATH = path.join(
  REPO_ROOT,
  'docs/developers/daemon-rest-api.openapi.json',
);

interface JsonSchemaObject {
  properties?: Record<string, { enum?: readonly string[] }>;
  additionalProperties?: boolean;
}

const DISCUSSION_FIELDS: Record<
  keyof GitHubPullRequestDiscussionSummary,
  true
> = {
  number: true,
  title: true,
  url: true,
  state: true,
  headSha: true,
  reviewDecision: true,
  observedAt: true,
  verificationReport: true,
  verificationReportWindowTruncated: true,
  unresolvedThreads: true,
  totalUnresolvedThreads: true,
  unresolvedThreadsTruncated: true,
  unresolvedThreadsWindowTruncated: true,
  recentComments: true,
  recentCommentsTruncated: true,
};

const VERIFICATION_REPORT_FIELDS: Record<
  keyof GitHubPrVerificationReport,
  true
> = {
  id: true,
  url: true,
  createdAt: true,
  author: true,
  status: true,
  reason: true,
  headSha: true,
  matchesHead: true,
  assertionsSummary: true,
  targetedGatesSummary: true,
  flakinessGateSummary: true,
  summaryMarkdown: true,
  findingsMarkdown: true,
  truncated: true,
};

const THREAD_FIELDS: Record<keyof GitHubPrUnresolvedThread, true> = {
  id: true,
  path: true,
  line: true,
  isOutdated: true,
  severity: true,
  url: true,
  commentCount: true,
  firstComment: true,
  latestComment: true,
};

const THREAD_COMMENT_FIELDS: Record<keyof GitHubPrThreadComment, true> = {
  id: true,
  url: true,
  createdAt: true,
  author: true,
  body: true,
  truncated: true,
};

const RECENT_COMMENT_FIELDS: Record<keyof GitHubPrRecentComment, true> = {
  id: true,
  kind: true,
  author: true,
  createdAt: true,
  url: true,
  reviewState: true,
  body: true,
  truncated: true,
};

describe('OpenAPI PR discussion schema contract', () => {
  it('matches every Core producer field and closed verification enum without additionalProperties', () => {
    const doc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf8')) as {
      components: { schemas: Record<string, JsonSchemaObject> };
    };
    const schemas = doc.components.schemas;

    const checks: Array<[string, Record<string, true>]> = [
      ['GitHubPrDiscussion', DISCUSSION_FIELDS],
      ['GitHubPrVerificationReport', VERIFICATION_REPORT_FIELDS],
      ['GitHubPrUnresolvedThread', THREAD_FIELDS],
      ['GitHubPrThreadComment', THREAD_COMMENT_FIELDS],
      ['GitHubPrRecentComment', RECENT_COMMENT_FIELDS],
    ];

    for (const [schemaName, expectedFields] of checks) {
      const schema = schemas[schemaName];
      expect(schema, `missing schema ${schemaName}`).toBeDefined();
      expect(schema?.additionalProperties).toBe(false);
      expect(Object.keys(schema?.properties ?? {}).sort()).toEqual(
        Object.keys(expectedFields).sort(),
      );
    }

    const reportProps = schemas['GitHubPrVerificationReport']?.properties;
    expect(reportProps?.['status']?.enum).toEqual([
      ...GITHUB_PR_VERIFICATION_STATUSES,
    ]);
    expect(reportProps?.['reason']?.enum).toEqual([
      ...GITHUB_PR_VERIFICATION_REASONS,
    ]);
  });
});
