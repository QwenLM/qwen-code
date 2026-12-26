/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { matchesHexShaPrefix } from '../../utils/prAttention';
import type { PrConflictPromptDetails } from './pr-messages';

export const DEFAULT_CONFLICT_PREFLIGHT_TIMEOUT_MS = 2500;

export interface PrConflictPreflightData {
  readonly status: 'clean' | 'conflicting' | 'unavailable';
  readonly reason?: string;
  readonly baseRef?: string;
  readonly baseRefRemoteName?: string;
  readonly headRef?: string;
  readonly headSha?: string;
  readonly behindCount?: number;
  readonly aheadCount?: number;
  readonly isShallow?: boolean;
  readonly partialCloneFilter?: string;
  readonly conflictedFiles?: readonly string[];
  readonly totalConflictedFiles?: number;
  readonly truncated?: boolean;
}

export interface PrConflictPreflightRequest {
  readonly workspaceCwd: string;
  readonly sessionId: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly baseRef?: string;
  readonly headRefName?: string;
  readonly headSha?: string;
  readonly signal?: AbortSignal;
}

export type PrConflictPreflightFetcher = (
  request: PrConflictPreflightRequest,
) => Promise<PrConflictPreflightData | null | undefined>;

export function isValidConflictPreflightData(
  value: PrConflictPreflightData | null | undefined,
  headSha?: string,
): value is PrConflictPreflightData {
  if (!value) return false;
  const { status, conflictedFiles } = value;
  return (
    (status === 'clean' ||
      status === 'conflicting' ||
      status === 'unavailable') &&
    (!headSha || matchesHexShaPrefix(value.headSha, headSha)) &&
    [
      value.headRef,
      value.baseRef,
      value.baseRefRemoteName,
      value.partialCloneFilter,
    ].every((field) => field === undefined || typeof field === 'string') &&
    (conflictedFiles === undefined ||
      (Array.isArray(conflictedFiles) &&
        conflictedFiles.every((file) => typeof file === 'string')))
  );
}

/**
 * Fail-open bounded conflict preflight probe. Returns `null` on timeout,
 * abort, malformed response, or any transport error so suggestion actions
 * never block on preflight availability.
 */
export async function probePrConflictPreflight(
  fetcher: PrConflictPreflightFetcher | undefined,
  request: PrConflictPreflightRequest,
  options?: { readonly timeoutMs?: number },
): Promise<PrConflictPreflightData | null> {
  if (!fetcher || request.signal?.aborted) return null;
  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_CONFLICT_PREFLIGHT_TIMEOUT_MS;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  request.signal?.addEventListener('abort', onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    const result = await Promise.race([
      Promise.resolve()
        .then(() => fetcher({ ...request, signal: controller.signal }))
        .catch(() => null),
      timeoutPromise,
    ]);
    return isValidConflictPreflightData(result, request.headSha)
      ? result
      : null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    request.signal?.removeEventListener('abort', onParentAbort);
  }
}

export function buildConflictPromptDetails(
  pr: { readonly headRefName?: string; readonly baseRefName?: string },
  preflight?: PrConflictPreflightData | null,
): PrConflictPromptDetails | undefined {
  const headRefName = pr.headRefName?.trim() || preflight?.headRef?.trim();
  const preflightBaseRef = preflight?.baseRef?.trim() || undefined;
  const baseRefName = preflightBaseRef || pr.baseRefName?.trim() || undefined;
  const baseRemoteName = preflightBaseRef
    ? preflight?.baseRefRemoteName?.trim() || undefined
    : undefined;
  const baseRefResolved = Boolean(
    preflightBaseRef &&
      (baseRemoteName || preflightBaseRef.startsWith('refs/remotes/')),
  );
  const behindCount =
    typeof preflight?.behindCount === 'number' &&
    Number.isSafeInteger(preflight.behindCount) &&
    preflight.behindCount > 0
      ? preflight.behindCount
      : undefined;
  const conflictedFiles =
    preflight?.status === 'conflicting' && preflight.conflictedFiles?.length
      ? preflight.conflictedFiles
      : undefined;
  const shallowUnrelatedHistories =
    preflight?.status === 'unavailable' &&
    preflight.reason === 'shallow_unrelated_histories';
  const partialCloneFilter = preflight?.partialCloneFilter?.trim() || undefined;

  if (
    !headRefName &&
    !baseRefName &&
    behindCount === undefined &&
    !conflictedFiles &&
    !shallowUnrelatedHistories &&
    !partialCloneFilter
  ) {
    return undefined;
  }
  return {
    ...(headRefName ? { headRefName } : {}),
    ...(baseRefName ? { baseRefName } : {}),
    ...(baseRemoteName ? { baseRemoteName } : {}),
    ...(baseRefResolved ? { baseRefResolved: true } : {}),
    ...(behindCount !== undefined ? { behindCount } : {}),
    ...(conflictedFiles
      ? {
          conflictedFiles,
          ...(preflight?.totalConflictedFiles !== undefined
            ? { conflictedFilesTotal: preflight.totalConflictedFiles }
            : {}),
          ...(preflight?.truncated ? { conflictedFilesTruncated: true } : {}),
        }
      : {}),
    ...(shallowUnrelatedHistories ? { shallowUnrelatedHistories: true } : {}),
    ...(partialCloneFilter ? { partialCloneFilter } : {}),
  };
}
