/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

export interface GitHubPrAttentionReview {
  headSha: string;
  headPushedAt?: number;
  requestKey?: string;
  targetsCurrentHead?: boolean;
  threadKey?: string;
  rerequestedAt?: number;
  noRequests?: true;
  noThreads?: true;
}

export const HEAD_SHA_PATTERN = /^[a-f0-9]{40}$/i;

export const PR_ATTENTION_COMMENT_QUERY_FIELDS = `      timelineItems(last: 20, itemTypes: [REVIEW_REQUESTED_EVENT]) {
        pageInfo { hasPreviousPage }
        nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } }
      }
      reviewRequests(first: 20) {
        pageInfo { hasNextPage }
        nodes { requestedReviewer { ... on User { login } } }
      }
      commits(last: 1) {
        nodes { commit { pushedDate } }
      }`;

export const PR_WATCH_ATTENTION_FINGERPRINT_FIELDS = `  reviewRequests {
    totalCount
  }
  timelineItems(last: 1, itemTypes: [REVIEW_REQUESTED_EVENT]) {
    totalCount
    nodes {
      createdAt
      requestedReviewer {
        ... on User {
          login
        }
      }
    }
  }`;

export function newestReviewRequestEvent(connection: unknown): string {
  if (!connection || typeof connection !== 'object') return '';
  const nodes = (connection as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return '';
  let bestAt = Number.NEGATIVE_INFINITY;
  let best = '';
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const event = node as {
      createdAt?: unknown;
      requestedReviewer?: { login?: unknown } | null;
    };
    if (typeof event.createdAt !== 'string') continue;
    const at = Date.parse(event.createdAt);
    if (!Number.isFinite(at)) continue;
    const login =
      typeof event.requestedReviewer?.login === 'string'
        ? event.requestedReviewer.login
        : '';
    const value = `${event.createdAt}|${login}`;
    if (at > bestAt || (at === bestAt && value > best)) {
      bestAt = at;
      best = value;
    }
  }
  return best;
}

export function hasControlChar(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

export function commentNodes(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [];
  const nodes = (value as Record<string, unknown>)['nodes'];
  return Array.isArray(nodes) ? nodes : [];
}

function completeNodes(value: unknown, limit: number): unknown[] | undefined {
  const page = value as {
    nodes?: unknown;
    pageInfo?: { hasPreviousPage?: unknown };
  } | null;
  if (
    page?.pageInfo?.hasPreviousPage !== false ||
    !Array.isArray(page.nodes) ||
    page.nodes.length > limit
  )
    return undefined;
  return page.nodes;
}

function validNodeId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length <= 256 &&
    id.trim().length > 0 &&
    !hasControlChar(id)
  );
}

function attentionKey(ids: string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(ids.sort()))
    .digest('hex')
    .slice(0, 16);
}

function completeForwardNodes(
  value: unknown,
  limit: number,
): unknown[] | undefined {
  const page = value as {
    nodes?: unknown;
    pageInfo?: { hasNextPage?: unknown };
  } | null;
  if (
    page?.pageInfo?.hasNextPage !== false ||
    !Array.isArray(page.nodes) ||
    page.nodes.length > limit
  )
    return undefined;
  return page.nodes;
}

function reviewRequests(record: Record<string, unknown>, headSha: string) {
  const nodes = completeNodes(record['latestOpinionatedReviews'], 20);
  if (!nodes) return undefined;
  const pending = completeForwardNodes(record['reviewRequests'], 20);
  const timeline = completeNodes(record['timelineItems'], 20);
  const active = new Set(
    (pending ?? []).map(
      (n) =>
        (n as { requestedReviewer?: { login?: string } } | null)
          ?.requestedReviewer?.login,
    ),
  );
  const requests = new Map<string, number>();
  if (pending && timeline) {
    for (const item of timeline) {
      const event = item as {
        createdAt?: string;
        requestedReviewer?: { login?: string };
      } | null;
      const login = event?.requestedReviewer?.login;
      if (login && active.has(login) && event?.createdAt)
        requests.set(login, Date.parse(event.createdAt));
    }
  }
  let rerequestedAt = -Infinity;
  const ids = new Set<string>();
  let targetsCurrentHead = false;
  for (const node of nodes) {
    const review = node as {
      id?: unknown;
      state?: unknown;
      submittedAt?: unknown;
      author?: { login?: string };
      commit?: { oid?: unknown };
    } | null;
    if (review?.state === 'APPROVED' || review?.state === 'DISMISSED') continue;
    const oid = review?.commit?.oid;
    if (
      review?.state !== 'CHANGES_REQUESTED' ||
      !validNodeId(review.id) ||
      typeof review.submittedAt !== 'string' ||
      !Number.isFinite(Date.parse(review.submittedAt)) ||
      typeof oid !== 'string' ||
      !HEAD_SHA_PATTERN.test(oid)
    )
      return undefined;
    ids.add(review.id);
    const requested = requests.get(review.author?.login ?? '');
    rerequestedAt = Math.max(
      rerequestedAt,
      requested !== undefined && requested > Date.parse(review.submittedAt)
        ? requested
        : NaN,
    );
    targetsCurrentHead ||= oid.toLowerCase() === headSha;
  }
  return ids.size
    ? {
        requestKey: attentionKey([...ids]),
        targetsCurrentHead,
        ...(Number.isFinite(rerequestedAt) ? { rerequestedAt } : {}),
      }
    : { noRequests: true as const };
}

function unresolvedThreadEvidence(value: unknown) {
  const nodes = completeNodes(value, 100);
  if (!nodes) return undefined;
  const ids = new Set<string>();
  for (const node of nodes) {
    const thread = node as {
      id?: unknown;
      isResolved?: unknown;
      latest?: unknown;
      comments?: unknown;
    } | null;
    if (thread?.isResolved === true) continue;
    if (thread?.isResolved !== false) return undefined;
    const first = commentNodes(thread.comments)[0] as
      | { pullRequestReview?: { state?: unknown } }
      | undefined;
    if (first?.pullRequestReview?.state === 'PENDING') continue;
    const last = commentNodes(thread.latest)[0] as
      | { id?: unknown; state?: unknown }
      | undefined;
    if (
      !validNodeId(thread.id) ||
      !validNodeId(last?.id) ||
      last.state !== 'SUBMITTED'
    )
      return undefined;
    ids.add(JSON.stringify([thread.id, last.id]));
  }
  return ids.size
    ? { threadKey: attentionKey([...ids]) }
    : { noThreads: true as const };
}

function headPushedAt(record: Record<string, unknown>): number | undefined {
  const nodes = (record['commits'] as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes) || nodes.length !== 1) return undefined;
  const commit = (nodes[0] as { commit?: { pushedDate?: unknown } } | null)
    ?.commit;
  if (typeof commit?.pushedDate !== 'string') return undefined;
  const pushed = Date.parse(commit.pushedDate);
  return Number.isFinite(pushed) ? pushed : undefined;
}

export function parseAttentionReview(
  record: Record<string, unknown>,
): GitHubPrAttentionReview | undefined {
  const head = record['headRefOid'];
  if (typeof head !== 'string' || !HEAD_SHA_PATTERN.test(head))
    return undefined;
  const headSha = head.toLowerCase();
  const pushed = headPushedAt(record);
  return {
    headSha,
    ...(pushed !== undefined ? { headPushedAt: pushed } : {}),
    ...reviewRequests(record, headSha),
    ...unresolvedThreadEvidence(record['reviewThreads']),
  };
}
