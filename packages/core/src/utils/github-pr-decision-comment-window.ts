/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DECISION_COMMENTS_WINDOW = 100;
export const DECISION_MIDDLE_COMMENTS_PAGE_MAX = 8;

// Only comment-heavy PRs pay for a second round trip: `comments(last: N)` already
// covers every comment when the PR has at most N of them.
export const DECISION_EARLY_COMMENTS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number
      earlyComments: comments(first: ${DECISION_COMMENTS_WINDOW}) {
        pageInfo { hasNextPage }
        nodes { id author { login } createdAt updatedAt body url }
      }
    }
  }
}`;

export const DECISION_MIDDLE_COMMENTS_PAGE_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number
      comments(last: ${DECISION_COMMENTS_WINDOW}, before: $before) {
        pageInfo { hasPreviousPage startCursor }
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

function collectNodeIds(nodes: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const node of nodes) {
    if (!isRecord(node)) continue;
    const rawId = node['id'];
    if (typeof rawId === 'string' && rawId.trim().length > 0) {
      ids.add(rawId.trim());
    }
  }
  return ids;
}

function hasAnyIntersection(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left.size === 0 || right.size === 0) return false;
  for (const item of left) {
    if (right.has(item)) return true;
  }
  return false;
}

interface InitialCommentsWindow {
  totalCount?: number;
  hasPreviousPage: boolean;
  startCursor?: string;
  nodeIds: Set<string>;
  exceedsWindow: boolean;
}

function extractInitialCommentsWindow(
  rawJson: string,
): InitialCommentsWindow | undefined {
  const comments = decisionPullRequestRecord(rawJson)?.pullRequest['comments'];
  if (!isRecord(comments)) return undefined;
  const rawTotal = comments['totalCount'];
  const totalCount =
    typeof rawTotal === 'number' && Number.isFinite(rawTotal)
      ? rawTotal
      : undefined;
  const pageInfo = isRecord(comments['pageInfo'])
    ? comments['pageInfo']
    : undefined;
  const hasPreviousPage = pageInfo?.['hasPreviousPage'] === true;
  const rawStartCursor = pageInfo?.['startCursor'];
  const startCursor =
    typeof rawStartCursor === 'string' && rawStartCursor.length > 0
      ? rawStartCursor
      : undefined;
  const nodes = Array.isArray(comments['nodes'])
    ? (comments['nodes'] as unknown[])
    : [];
  const exceedsWindow =
    hasPreviousPage ||
    (totalCount !== undefined && totalCount > DECISION_COMMENTS_WINDOW);
  return {
    ...(totalCount !== undefined ? { totalCount } : {}),
    hasPreviousPage,
    ...(startCursor ? { startCursor } : {}),
    nodeIds: collectNodeIds(nodes),
    exceedsWindow,
  };
}

function mergeEarlyComments(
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

function extractEarlyCommentsMeta(
  earlyJson: string,
  prNumber: number,
): { nodeIds: Set<string>; hasNextPage?: boolean } | undefined {
  const earlyPullRequest = decisionPullRequestRecord(earlyJson)?.pullRequest;
  if (earlyPullRequest?.['number'] !== prNumber) return undefined;
  const earlyComments = earlyPullRequest['earlyComments'];
  if (!isRecord(earlyComments) || !Array.isArray(earlyComments['nodes'])) {
    return undefined;
  }
  const pageInfo = isRecord(earlyComments['pageInfo'])
    ? earlyComments['pageInfo']
    : undefined;
  const hasNextPage =
    typeof pageInfo?.['hasNextPage'] === 'boolean'
      ? pageInfo['hasNextPage']
      : undefined;
  return {
    nodeIds: collectNodeIds(earlyComments['nodes'] as unknown[]),
    ...(hasNextPage !== undefined ? { hasNextPage } : {}),
  };
}

function extractMiddleCommentsPage(
  pageJson: string,
  prNumber: number,
):
  | {
      nodes: unknown[];
      nodeIds: Set<string>;
      hasPreviousPage: boolean;
      startCursor?: string;
    }
  | undefined {
  const pullRequest = decisionPullRequestRecord(pageJson)?.pullRequest;
  if (pullRequest?.['number'] !== prNumber) return undefined;
  const comments = pullRequest['comments'];
  if (!isRecord(comments) || !Array.isArray(comments['nodes'])) {
    return undefined;
  }
  const pageInfo = isRecord(comments['pageInfo'])
    ? comments['pageInfo']
    : undefined;
  const hasPreviousPage = pageInfo?.['hasPreviousPage'] === true;
  const rawStartCursor = pageInfo?.['startCursor'];
  const startCursor =
    typeof rawStartCursor === 'string' && rawStartCursor.length > 0
      ? rawStartCursor
      : undefined;
  const nodes = comments['nodes'] as unknown[];
  return {
    nodes,
    nodeIds: collectNodeIds(nodes),
    hasPreviousPage,
    ...(startCursor ? { startCursor } : {}),
  };
}

function appendMiddleComments(
  rawJson: string,
  middleNodes: readonly unknown[],
): string | undefined {
  const target = decisionPullRequestRecord(rawJson);
  if (!target) return undefined;
  target.pullRequest['middleComments'] = { nodes: middleNodes };
  return JSON.stringify(target.root);
}

export async function expandDecisionCommentWindow(
  initialStdout: string,
  prNumber: number,
  fetchPage: (
    query: string,
    extraVars?: ReadonlyArray<readonly [string, string]>,
  ) => Promise<{ stdout: string; error?: unknown }>,
  signal?: AbortSignal,
): Promise<{ stdout: string; truncated: boolean }> {
  const initial = extractInitialCommentsWindow(initialStdout);
  if (!initial || !initial.exceedsWindow) {
    return { stdout: initialStdout, truncated: false };
  }
  if (signal?.aborted) {
    return { stdout: initialStdout, truncated: true };
  }
  const early = await fetchPage(DECISION_EARLY_COMMENTS_QUERY);
  if (early.error || early.stdout.trim().length === 0) {
    return { stdout: initialStdout, truncated: true };
  }
  const mergedEarly = mergeEarlyComments(initialStdout, early.stdout, prNumber);
  const earlyMeta = extractEarlyCommentsMeta(early.stdout, prNumber);
  if (!mergedEarly || !earlyMeta) {
    return { stdout: initialStdout, truncated: true };
  }

  const seenIds = new Set<string>(initial.nodeIds);
  for (const id of earlyMeta.nodeIds) seenIds.add(id);
  const hasPositiveTotalCount =
    initial.totalCount !== undefined && initial.totalCount > 0;
  const overlapsInitial = hasAnyIntersection(
    earlyMeta.nodeIds,
    initial.nodeIds,
  );
  const coveredTotalCount =
    hasPositiveTotalCount && seenIds.size >= initial.totalCount!;
  if (overlapsInitial || earlyMeta.hasNextPage === false || coveredTotalCount) {
    return { stdout: mergedEarly, truncated: false };
  }

  if (!initial.hasPreviousPage || !initial.startCursor) {
    return { stdout: mergedEarly, truncated: true };
  }

  const middleNodes: unknown[] = [];
  let cursor = initial.startCursor;
  const seenCursors = new Set<string>([cursor]);
  let closed = false;

  for (let page = 1; page <= DECISION_MIDDLE_COMMENTS_PAGE_MAX; page += 1) {
    if (signal?.aborted) break;
    const extra = await fetchPage(DECISION_MIDDLE_COMMENTS_PAGE_QUERY, [
      ['before', cursor],
    ]);
    if (extra.error || extra.stdout.trim().length === 0) break;
    const pageData = extractMiddleCommentsPage(extra.stdout, prNumber);
    if (!pageData) break;
    middleNodes.push(...pageData.nodes);
    const overlapsEarly = hasAnyIntersection(
      pageData.nodeIds,
      earlyMeta.nodeIds,
    );
    for (const id of pageData.nodeIds) seenIds.add(id);
    const reachedTotalCount =
      hasPositiveTotalCount && seenIds.size >= initial.totalCount!;
    if (!pageData.hasPreviousPage || overlapsEarly || reachedTotalCount) {
      closed = true;
      break;
    }
    if (!pageData.startCursor || seenCursors.has(pageData.startCursor)) {
      break;
    }
    seenCursors.add(pageData.startCursor);
    cursor = pageData.startCursor;
  }

  const stdout =
    middleNodes.length > 0
      ? (appendMiddleComments(mergedEarly, middleNodes) ?? mergedEarly)
      : mergedEarly;
  return { stdout, truncated: !closed };
}
