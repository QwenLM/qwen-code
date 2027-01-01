/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared GitHub REST/rate-limit/watch-abort protocol primitives (no
 * ChannelBase dependency), shared by both the Legacy GithubAdapter and the
 * managed GitHub path so rate-limit classification and timer bounds never
 * diverge.
 */

/**
 * Node's setTimeout clamps delays above 2^31-1 ms to ~1 ms (immediate fire).
 * A hostile proxy's retry-after or an extreme clock skew against
 * x-ratelimit-reset could otherwise produce such a value and turn the retry
 * cooldown into an instant retry storm. Cap the delay at the timer maximum.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** GitHub's wording for a secondary (abuse) rate limit. */
export const SECONDARY_RATE_LIMIT_MESSAGE =
  /secondary rate limit|abuse detection/i;

/** Repository full-name shape: owner/repo, no whitespace or path separators. */
export const REPOSITORY_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface GithubRequestError {
  status?: number;
  message?: unknown;
  response?: { headers?: Record<string, string | number> };
}

/**
 * A rate-limit header value (remaining count or reset epoch) as a
 * non-negative integer; absent or malformed is undefined. GitHub sends
 * these as decimal strings; a number is accepted for tests and proxies.
 */
export function parseRateLimitCount(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  }
  return typeof value === 'string' && /^\d+$/.test(value)
    ? Number(value)
    : undefined;
}

/** `x-ratelimit-remaining` as a count; absent or malformed is undefined. */
export function rateLimitRemaining(err: unknown): number | undefined {
  return parseRateLimitCount(
    (err as GithubRequestError).response?.headers?.['x-ratelimit-remaining'],
  );
}

/**
 * A 403 or 429 carrying one of GitHub's rate-limit signals: an exhausted
 * budget, `retry-after`, or the secondary-limit wording. GitHub sends a
 * secondary limit with quota left and not always with `retry-after`, and its
 * wording has changed before, so no single signal is required.
 */
export function isRateLimitAnswer(err: unknown): boolean {
  const e = err as GithubRequestError;
  return (
    (e.status === 403 || e.status === 429) &&
    (rateLimitRemaining(err) === 0 ||
      e.response?.headers?.['retry-after'] !== undefined ||
      SECONDARY_RATE_LIMIT_MESSAGE.test(String(e.message)))
  );
}

/**
 * How long a rate-limit answer asks to wait: a positive `retry-after`, or a
 * future `x-ratelimit-reset` when the budget is exhausted; undefined when it
 * names neither.
 */
export function rateLimitWaitHintMs(err: unknown): number | undefined {
  const headers = (err as GithubRequestError | null)?.response?.headers;
  if (!headers) return undefined;
  const retryAfter = Number(headers['retry-after'] ?? NaN);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  if (rateLimitRemaining(err) !== 0) return undefined;
  const untilReset = Number(headers['x-ratelimit-reset']) * 1000 - Date.now();
  return Number.isFinite(untilReset) && untilReset > 0 ? untilReset : undefined;
}

/**
 * Fail-fast statuses that condemn the WHOLE watch pass, not just one PR: a bad
 * credential or an exhausted rate budget is shared by every watched PR, so
 * walking the rest of the set would issue one doomed request per PR per poll
 * (~1,800 rejected calls/hour at the cap) for the whole reset window. Per-PR
 * permanent statuses (404/410/451) stay isolated: one deleted PR must not stop
 * the others from being watched. A 403 aborts the pass only when it is provably
 * a shared rate limit; a per-repo permission 403 (a fine-grained token lacking
 * access to one repo) is isolated to that PR, since bindings come from
 * sessions, not the token's grants (R1-11). The notification lane stops a poll
 * on the same answers (classifyThreadFailure).
 */
export function isWatchPassAbortError(err: unknown): boolean {
  const e = err as GithubRequestError;
  if (e.status === 401 || e.status === 429) return true;
  // A 403 aborts only as a rate limit; a bare permission 403 (quota left, no
  // retry-after, no limit wording) stays per-PR so it cannot starve the other
  // watched PRs.
  return e.status === 403 && isRateLimitAnswer(err);
}
