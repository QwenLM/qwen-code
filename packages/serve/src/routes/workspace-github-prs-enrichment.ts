/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { SessionPrVerification } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { GitHubPullRequest } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { verificationHeadMatches } from '../server/pr-watch-evaluator.js';
import { prWatchIdentityFromUrl } from '../server/pr-watch-observation.js';
import {
  defaultPrWatchDir,
  defaultPrWatchUiDir,
  readPrWatchState,
  type PrWatchState,
  type PrWatchUiDirOptions,
} from '../server/pr-watch-store.js';

export type EnrichedGitHubPullRequest = GitHubPullRequest & {
  unresolvedReviewThreads?: number;
  unresolvedReviewThreadsTruncated?: true;
  verification?: SessionPrVerification;
};

const MAX_ENRICH_CONCURRENCY = 8;

function pickFresherWatchState(
  current: PrWatchState | undefined,
  candidate: PrWatchState,
): PrWatchState {
  if (!current) return candidate;
  const currentTs = Date.parse(current.observedAt ?? '');
  const candidateTs = Date.parse(candidate.observedAt ?? '');
  if (Number.isNaN(candidateTs)) return current;
  if (Number.isNaN(currentTs) || candidateTs > currentTs) return candidate;
  return current;
}

export function resolvePrWatchLookupDirs(options: {
  explicitDir?: string;
  sessionRuntimeBaseDir?: string;
  primaryWorkspaceCwd?: string;
  uiWatchDirOptions?: PrWatchUiDirOptions;
}): string[] {
  if (options.explicitDir) return [options.explicitDir];
  const collect = (): string[] => {
    const dirs: string[] = [defaultPrWatchDir()];
    if (options.primaryWorkspaceCwd) {
      const uiDir = defaultPrWatchUiDir(
        options.primaryWorkspaceCwd,
        options.uiWatchDirOptions,
      );
      if (!dirs.includes(uiDir)) dirs.push(uiDir);
    }
    return dirs;
  };
  return options.sessionRuntimeBaseDir
    ? Storage.runWithResolvedRuntimeBaseDir(
        options.sessionRuntimeBaseDir,
        collect,
      )
    : collect();
}

async function readLatestWatchStateForPr(
  prUrl: string,
  watchDirs: readonly string[],
): Promise<PrWatchState | undefined> {
  const identity = prWatchIdentityFromUrl(prUrl);
  if (!identity) return undefined;
  let best: PrWatchState | undefined;
  for (const dir of watchDirs) {
    try {
      const outcome = await readPrWatchState(dir, identity);
      if (outcome.kind === 'state') {
        best = pickFresherWatchState(best, outcome.state);
      }
    } catch {
      // Best-effort read-only enrichment; never fail the PR list route.
    }
  }
  return best;
}

function applyWatchStateToPullRequest(
  pr: GitHubPullRequest,
  state: PrWatchState | undefined,
): EnrichedGitHubPullRequest {
  if (!state) return pr;

  const prHead = pr.headSha;
  const effectiveHead = prHead ?? state.headSha;
  const stateMatchesHead = prHead
    ? Boolean(state.headSha) && verificationHeadMatches(state.headSha, prHead)
    : true;

  const verification =
    state.verification &&
    effectiveHead &&
    verificationHeadMatches(state.verification.headSha, effectiveHead)
      ? state.verification
      : undefined;

  const observedMs = Date.parse(
    state.detailObservedAt ?? state.observedAt ?? '',
  );
  const commentsMs = state.commentsObservedAt
    ? Date.parse(state.commentsObservedAt)
    : NaN;
  const commentsFresh =
    state.commentsObservedAt !== undefined &&
    Number.isFinite(commentsMs) &&
    (!Number.isFinite(observedMs) || commentsMs >= observedMs);
  const threadsObserved =
    stateMatchesHead && state.commentsObservedAt !== undefined;
  const unresolvedReviewThreadsTruncated =
    threadsObserved && state.unresolvedReviewThreadsTruncated === true
      ? true
      : undefined;
  const unresolvedReviewThreads = !threadsObserved
    ? undefined
    : typeof state.unresolvedReviewThreads === 'number'
      ? state.unresolvedReviewThreads
      : commentsFresh && unresolvedReviewThreadsTruncated !== true
        ? 0
        : undefined;

  const mergeable: GitHubPullRequest['mergeable'] =
    pr.mergeable === 'mergeable' || pr.mergeable === 'conflicting'
      ? pr.mergeable
      : stateMatchesHead &&
          (state.mergeable === 'mergeable' || state.mergeable === 'conflicting')
        ? state.mergeable
        : pr.mergeable;

  if (
    verification === undefined &&
    unresolvedReviewThreads === undefined &&
    unresolvedReviewThreadsTruncated === undefined &&
    mergeable === pr.mergeable
  ) {
    return pr;
  }

  return {
    ...pr,
    ...(mergeable !== undefined ? { mergeable } : {}),
    ...(unresolvedReviewThreads !== undefined
      ? { unresolvedReviewThreads }
      : {}),
    ...(unresolvedReviewThreadsTruncated !== undefined
      ? { unresolvedReviewThreadsTruncated }
      : {}),
    ...(verification !== undefined ? { verification } : {}),
  };
}

/**
 * Enriches open/draft PR list items with read-only local PR watch state
 * (current-head sandboxed verification, unresolved review thread count, and
 * fallback mergeability) so unbound or cross-workspace PRs carry accurate
 * attention and ready-to-merge signals without extra GitHub API calls.
 */
export async function enrichPullRequestsWithPrWatchState(
  pullRequests: readonly GitHubPullRequest[],
  watchDirs: readonly string[],
): Promise<EnrichedGitHubPullRequest[]> {
  if (pullRequests.length === 0 || watchDirs.length === 0) {
    return [...pullRequests];
  }

  const enriched: EnrichedGitHubPullRequest[] = [...pullRequests];
  const openIndices: number[] = [];
  for (let i = 0; i < pullRequests.length; i += 1) {
    const pr = pullRequests[i]!;
    if (pr.state === 'open' || pr.state === 'draft') {
      openIndices.push(i);
    }
  }
  if (openIndices.length === 0) return enriched;

  let cursor = 0;
  const workerCount = Math.min(MAX_ENRICH_CONCURRENCY, openIndices.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < openIndices.length) {
        const index = openIndices[cursor++]!;
        const pr = pullRequests[index]!;
        const state = await readLatestWatchStateForPr(pr.url, watchDirs);
        enriched[index] = applyWatchStateToPullRequest(pr, state);
      }
    }),
  );

  return enriched;
}
