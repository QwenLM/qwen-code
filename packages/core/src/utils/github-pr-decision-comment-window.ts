/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DECISION_COMMENTS_WINDOW = 100;

// Only comment-heavy PRs pay for a second round trip: `comments(last: N)` already
// covers every comment when the PR has at most N of them.
export const DECISION_EARLY_COMMENTS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number
      earlyComments: comments(first: ${DECISION_COMMENTS_WINDOW}) {
        nodes { id author { login } createdAt updatedAt body url }
      }
    }
  }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decisionPullRequestRecord(
  rawJson: string,
):
  | { root: Record<string, unknown>; pullRequest: Record<string, unknown> }
  | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const data = isRecord(parsed['data']) ? parsed['data'] : undefined;
  const repository = isRecord(data?.['repository'])
    ? data['repository']
    : undefined;
  const pullRequest = isRecord(repository?.['pullRequest'])
    ? repository['pullRequest']
    : undefined;
  return pullRequest ? { root: parsed, pullRequest } : undefined;
}

export function commentsExceedWindow(rawJson: string): boolean {
  const comments = decisionPullRequestRecord(rawJson)?.pullRequest['comments'];
  const totalCount = isRecord(comments) ? comments['totalCount'] : undefined;
  return (
    typeof totalCount === 'number' &&
    Number.isFinite(totalCount) &&
    totalCount > DECISION_COMMENTS_WINDOW
  );
}

export function mergeEarlyComments(
  rawJson: string,
  earlyJson: string,
  prNumber: number,
): string | undefined {
  const earlyPullRequest = decisionPullRequestRecord(earlyJson)?.pullRequest;
  if (earlyPullRequest?.['number'] !== prNumber) return undefined;
  const earlyComments = earlyPullRequest['earlyComments'];
  if (!isRecord(earlyComments) || !Array.isArray(earlyComments['nodes'])) {
    return undefined;
  }
  const target = decisionPullRequestRecord(rawJson);
  if (!target) return undefined;
  target.pullRequest['earlyComments'] = earlyComments;
  return JSON.stringify(target.root);
}
