/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sanitizeBoundedText } from './pr-comment-insights.js';
import type { SessionPrUnresolvedReviewThreadAuthor } from '../services/session-pr-service.js';

function hasControlChar(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

function commentNodes(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [];
  const nodes = (value as Record<string, unknown>)['nodes'];
  return Array.isArray(nodes) ? nodes : [];
}

export interface UnresolvedReviewThreadSummary {
  unresolvedReviewThreads: number;
  unresolvedReviewThreadAuthors?: SessionPrUnresolvedReviewThreadAuthor[];
}

/** Count unresolved submitted inline threads and group them by first-comment author. */
export function summarizeUnresolvedReviewThreads(
  rawThreads: readonly unknown[],
): UnresolvedReviewThreadSummary {
  let count = 0;
  const authorCounts = new Map<string, SessionPrUnresolvedReviewThreadAuthor>();
  for (const thread of rawThreads) {
    if (thread === null || typeof thread !== 'object') continue;
    const threadRecord = thread as Record<string, unknown>;
    if (threadRecord['isResolved'] !== false) continue;
    const firstComment = commentNodes(threadRecord['comments'])[0];
    if (firstComment !== null && typeof firstComment === 'object') {
      const commentRecord = firstComment as Record<string, unknown>;
      const reviewNode = commentRecord['pullRequestReview'];
      if (
        reviewNode !== null &&
        typeof reviewNode === 'object' &&
        (reviewNode as Record<string, unknown>)['state'] === 'PENDING'
      ) {
        continue;
      }
      const authorNode = commentRecord['author'];
      const rawLogin =
        authorNode !== null && typeof authorNode === 'object'
          ? (authorNode as Record<string, unknown>)['login']
          : undefined;
      if (typeof rawLogin === 'string' && !hasControlChar(rawLogin)) {
        const login = sanitizeBoundedText(rawLogin, 100);
        if (login.length > 0) {
          const loginKey = login.toLowerCase();
          const existing = authorCounts.get(loginKey);
          if (existing) {
            existing.author = login;
            existing.count += 1;
          } else {
            authorCounts.set(loginKey, { author: login, count: 1 });
          }
        }
      }
    }
    count += 1;
  }
  const unresolvedReviewThreadAuthors =
    count > 0 && authorCounts.size > 0
      ? [...authorCounts.entries()]
          .sort(([leftKey, left], [rightKey, right]) => {
            if (left.count !== right.count) {
              return right.count - left.count;
            }
            return leftKey.localeCompare(rightKey);
          })
          .map(([, entry]) => entry)
      : undefined;
  return { unresolvedReviewThreads: count, unresolvedReviewThreadAuthors };
}

/** Extract active reviewer logins for one opinionated review state, newest first. */
export function extractOpinionatedReviewLogins(
  rawOpinionated: readonly unknown[],
  targetState: 'APPROVED' | 'CHANGES_REQUESTED',
): string[] {
  const byLoginKey = new Map<
    string,
    { login: string; submittedAtMs: number }
  >();
  for (const review of rawOpinionated) {
    if (review === null || typeof review !== 'object') continue;
    const reviewRecord = review as Record<string, unknown>;
    if (reviewRecord['state'] !== targetState) continue;
    const authorNode = reviewRecord['author'];
    const rawLogin =
      authorNode !== null && typeof authorNode === 'object'
        ? (authorNode as Record<string, unknown>)['login']
        : undefined;
    if (typeof rawLogin !== 'string' || hasControlChar(rawLogin)) {
      continue;
    }
    const login = sanitizeBoundedText(rawLogin, 100);
    if (login.length === 0) {
      continue;
    }
    const loginKey = login.toLowerCase();
    const rawSubmittedAt = reviewRecord['submittedAt'];
    const parsedMs =
      typeof rawSubmittedAt === 'string' && rawSubmittedAt.length <= 64
        ? Date.parse(rawSubmittedAt)
        : Number.NaN;
    const submittedAtMs = Number.isFinite(parsedMs)
      ? parsedMs
      : Number.NEGATIVE_INFINITY;
    const existing = byLoginKey.get(loginKey);
    if (!existing || submittedAtMs >= existing.submittedAtMs) {
      byLoginKey.set(loginKey, { login, submittedAtMs });
    }
  }
  return [...byLoginKey.entries()]
    .sort(([leftKey, left], [rightKey, right]) => {
      if (left.submittedAtMs !== right.submittedAtMs) {
        return right.submittedAtMs > left.submittedAtMs ? 1 : -1;
      }
      return leftKey.localeCompare(rightKey);
    })
    .map(([, entry]) => entry.login);
}
