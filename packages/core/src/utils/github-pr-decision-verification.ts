/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractSandboxedVerificationReportBody,
  parseSandboxedVerificationFromComments,
  type SessionPrVerification,
} from './pr-comment-insights.js';

export const DECISION_VERIFICATION_BODY_MAX = 16_000;

export interface CollectedDecisionComment {
  id: string;
  author: string;
  authorObject?: { login: string };
  createdAt: string;
  updatedAt?: string;
  body: string;
  url?: string;
  createdAtMs: number;
}

export interface GitHubPullRequestVerification extends SessionPrVerification {
  isStale: boolean;
  url?: string;
  body?: string;
  bodyTruncated?: boolean;
}

function isDisallowedBodyCodePoint(code: number): boolean {
  if (code === 9 || code === 10) return false;
  if (code <= 31 || (code >= 127 && code <= 159)) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  return code === 0xfeff;
}

export function sanitizeVerificationBody(
  raw: string,
  maxLength: number = DECISION_VERIFICATION_BODY_MAX,
): { body?: string; bodyTruncated?: boolean } {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const filtered = Array.from(normalized)
    .filter((ch) => !isDisallowedBodyCodePoint(ch.codePointAt(0) ?? 0))
    .join('')
    .trim();
  if (filtered.length === 0) return {};
  let units = 0;
  let end = 0;
  let truncated = false;
  for (const ch of filtered) {
    if (units + ch.length > maxLength) {
      truncated = true;
      break;
    }
    units += ch.length;
    end += ch.length;
  }
  const body = filtered.slice(0, end);
  if (body.length === 0) return {};
  return { body, ...(truncated ? { bodyTruncated: true } : {}) };
}

function verificationHeadMatches(
  verificationHeadSha: string,
  currentHeadSha: string,
): boolean {
  const verification = verificationHeadSha.toLowerCase();
  const current = currentHeadSha.toLowerCase();
  return verification.startsWith(current) || current.startsWith(verification);
}

function commentRecencyMs(comment: CollectedDecisionComment): number {
  if (comment.updatedAt) {
    const parsed = Date.parse(comment.updatedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return comment.createdAtMs;
}

export function parseDecisionVerification(
  comments: readonly CollectedDecisionComment[],
  headSha: string | undefined,
): GitHubPullRequestVerification | undefined {
  if (comments.length === 0) return undefined;
  const ordered = [...comments].sort((left, right) => {
    const diff = commentRecencyMs(left) - commentRecencyMs(right);
    if (diff !== 0) return diff;
    if (left.createdAtMs !== right.createdAtMs) {
      return left.createdAtMs - right.createdAtMs;
    }
    return left.id.localeCompare(right.id);
  });
  const parsed = parseSandboxedVerificationFromComments(
    ordered.map((comment) => ({
      id: comment.id,
      author: comment.authorObject ?? null,
      createdAt: comment.createdAt,
      ...(comment.updatedAt ? { updatedAt: comment.updatedAt } : {}),
      body: comment.body,
    })),
  );
  if (!parsed) return undefined;
  const matched = parsed.commentId
    ? ordered.find((comment) => comment.id === parsed.commentId)
    : undefined;
  const { body, bodyTruncated } = matched
    ? sanitizeVerificationBody(
        extractSandboxedVerificationReportBody(matched.body),
        DECISION_VERIFICATION_BODY_MAX,
      )
    : {};
  const isStale = Boolean(
    parsed.headSha &&
      headSha &&
      !verificationHeadMatches(parsed.headSha, headSha),
  );
  return {
    ...parsed,
    isStale,
    ...(matched?.url ? { url: matched.url } : {}),
    ...(body ? { body } : {}),
    ...(bodyTruncated ? { bodyTruncated: true } : {}),
  };
}
