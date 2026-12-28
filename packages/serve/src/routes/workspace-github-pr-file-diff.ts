/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { GitHubPrActionFailureReason } from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import {
  GITHUB_PR_FILE_DIFF_MAX_PAGES,
  fetchGitHubPullRequestFilesPage,
  hasHeadShaConflict,
  isValidGitHubPrFilePath,
  resolveWorkspacePullRequestHead,
  type FetchGitHubPullRequestFilesPageResult,
  type GitHubPullRequestFileDiff,
  type GitHubPullRequestFileDiffPage,
  type ResolveWorkspacePullRequestHeadResult,
} from '@qwen-code/qwen-code-core/utils/github-pr-file-diff.js';
import {
  canonicalGhRepoArg,
  isSafeGhRepoArg,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveSessionManagedGitCwdForRoute,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  createRequestAbortScope,
  mapActionFailureToHttp,
  parsePrNumberParam,
  sendActionError,
} from './session-pr-actions-route.js';
import { applyReadHeaders } from './workspace-file-read.js';
import { repoSelectorHostProblem } from './workspace-github-pr-discussion.js';
import { envFingerprintForGh } from './workspace-github-prs.js';

const debugLogger = createDebugLogger('GITHUB_PR_FILE_DIFF');

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export const WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY =
  'workspace_github_pr_file_diff' as const;

export const WORKSPACE_PR_FILE_DIFF_CACHE_TTL_MS = 60_000;
export const WORKSPACE_PR_FILE_DIFF_CACHE_MAX_ENTRIES = 16;
export const WORKSPACE_PR_FILE_DIFF_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const WORKSPACE_PR_FILE_DIFF_CACHE_MAX_PR_BYTES = 1536 * 1024;

export interface WorkspacePrFileDiffCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxPrBytes?: number;
  now?: () => number;
}

export type WorkspacePrFileDiffOutcome =
  | {
      kind: 'ok';
      prUrl: string;
      prHost: string;
      headSha?: string;
      file: GitHubPullRequestFileDiff;
      fetchedAt: number;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
      fileNotFound?: boolean;
      prHost?: string;
      hostDisallowed?: boolean;
      fetchedAt: number;
    };

export interface WorkspacePrFileDiffPageLoader {
  resolveHead: (
    signal: AbortSignal,
  ) => Promise<ResolveWorkspacePullRequestHeadResult>;
  isResolvedHostAllowed: (host: string) => Promise<boolean>;
  fetchPage: (
    prUrl: string,
    page: number,
    signal: AbortSignal,
  ) => Promise<FetchGitHubPullRequestFilesPageResult>;
}

export interface WorkspacePrFileDiffCache {
  getOrLoad(
    workspaceCwd: string,
    repo: string | undefined,
    prNumber: number,
    filePath: string,
    loader: WorkspacePrFileDiffPageLoader,
    options?: {
      headSha?: string;
      refresh?: boolean;
      signal?: AbortSignal;
      scopeKey?: string;
      effectiveCwd?: string;
    },
  ): Promise<WorkspacePrFileDiffOutcome>;
  invalidate(workspaceCwd: string, prNumber?: number): void;
}

interface CachedPrDiffEntry {
  rootKey: string;
  workspaceCwd: string;
  cwdRootKey: string;
  number: number;
  prUrl: string;
  prHost: string;
  headSha?: string;
  startedAtSeq: number;
  fetchedAt: number;
  storedAt: number;
  fetchedPages: number;
  complete: boolean;
  filesByPath: Map<string, GitHubPullRequestFileDiff>;
  approxBytes: number;
}

type InflightStepResult =
  | {
      kind: 'ok';
      prUrl: string;
      prHost: string;
      headSha?: string;
      page: GitHubPullRequestFileDiffPage;
      fetchedAt: number;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
      hostDisallowed?: boolean;
      fetchedAt: number;
    };

interface InflightStepEntry {
  cacheKey: string;
  rootKey: string;
  workspaceCwd: string;
  cwdRootKey: string;
  number: number;
  startedAtSeq: number;
  controller: AbortController;
  subscribers: number;
  invalidated: boolean;
  promise: Promise<InflightStepResult>;
}

function approxFileBytes(file: GitHubPullRequestFileDiff): number {
  return (
    Buffer.byteLength(file.path, 'utf8') +
    (file.previousPath !== undefined
      ? Buffer.byteLength(file.previousPath, 'utf8')
      : 0) +
    (file.patch !== undefined ? Buffer.byteLength(file.patch, 'utf8') : 0) +
    (file.blobUrl !== undefined ? Buffer.byteLength(file.blobUrl, 'utf8') : 0) +
    128
  );
}

function abortedStepResult(now: () => number): InflightStepResult {
  return {
    kind: 'error',
    reason: 'failed',
    message: 'The GitHub request was aborted.',
    fetchedAt: now(),
  };
}

export function createWorkspacePrFileDiffCache(
  options: WorkspacePrFileDiffCacheOptions = {},
): WorkspacePrFileDiffCache {
  const ttlMs = Math.max(
    0,
    options.ttlMs ?? WORKSPACE_PR_FILE_DIFF_CACHE_TTL_MS,
  );
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? WORKSPACE_PR_FILE_DIFF_CACHE_MAX_ENTRIES),
  );
  const maxTotalBytes = Math.max(
    1024,
    Math.floor(
      options.maxTotalBytes ?? WORKSPACE_PR_FILE_DIFF_CACHE_MAX_TOTAL_BYTES,
    ),
  );
  const maxPrBytes = Math.max(
    1024,
    Math.min(
      maxTotalBytes,
      Math.floor(
        options.maxPrBytes ?? WORKSPACE_PR_FILE_DIFF_CACHE_MAX_PR_BYTES,
      ),
    ),
  );
  const now = options.now ?? (() => Date.now());

  const cache = new Map<string, CachedPrDiffEntry>();
  const inflight = new Map<string, InflightStepEntry>();
  let totalBytes = 0;
  let refreshSeq = 0;
  let nextReqSeq = 0;

  const invalidateInflightForCacheKey = (targetCacheKey: string): void => {
    for (const [key, entry] of Array.from(inflight.entries())) {
      if (entry.cacheKey === targetCacheKey) {
        entry.invalidated = true;
        inflight.delete(key);
      }
    }
  };

  const resolveRootKey = (workspaceCwd: string): string =>
    findGitRoot(workspaceCwd) ?? workspaceCwd;

  const makeCacheKey = (
    rootKey: string,
    repo: string | undefined,
    prNumber: number,
    scopeKey?: string,
  ): string =>
    `${rootKey}\u0000${scopeKey ?? ''}\u0000${repo ?? ''}\u0000${prNumber}`;

  const deleteCached = (key: string): void => {
    const existing = cache.get(key);
    if (!existing) return;
    totalBytes = Math.max(0, totalBytes - existing.approxBytes);
    cache.delete(key);
  };

  const readCached = (key: string): CachedPrDiffEntry | undefined => {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (now() - entry.storedAt >= ttlMs) {
      deleteCached(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  };

  const evictCachedUnlessMatches = (
    cacheKey: string,
    authoritativeUrl: string,
    authoritativeHeadSha: string | undefined,
  ): void => {
    const current = cache.get(cacheKey);
    if (!current) return;
    const sameUrl = current.prUrl === authoritativeUrl;
    const sameHead =
      authoritativeHeadSha === undefined ||
      current.headSha?.toLowerCase() === authoritativeHeadSha.toLowerCase();
    if (!(sameUrl && sameHead)) {
      deleteCached(cacheKey);
    }
  };

  const evictIfNeeded = (): void => {
    while (cache.size > maxEntries || totalBytes > maxTotalBytes) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      deleteCached(oldestKey);
    }
  };

  const upsertCachePage = (
    cacheKey: string,
    rootKey: string,
    workspaceCwd: string,
    cwdRootKey: string,
    prNumber: number,
    startedAtSeq: number,
    step: Extract<InflightStepResult, { kind: 'ok' }>,
  ): void => {
    if (ttlMs === 0) return;

    const existing = cache.get(cacheKey);
    if (existing !== undefined && existing.startedAtSeq > startedAtSeq) {
      // Never let a slower earlier fetch overwrite a newer refresh/load.
      return;
    }
    const sameHead =
      existing !== undefined &&
      existing.prUrl === step.prUrl &&
      existing.headSha === step.headSha;

    if (step.page.page === 1 || !sameHead) {
      if (step.page.page !== 1) return;
      let pageBytes = 0;
      const filesByPath = new Map<string, GitHubPullRequestFileDiff>();
      for (const file of step.page.files) {
        pageBytes += approxFileBytes(file);
        filesByPath.set(file.path, file);
      }
      deleteCached(cacheKey);
      if (pageBytes > maxPrBytes) return;
      cache.set(cacheKey, {
        rootKey,
        workspaceCwd,
        cwdRootKey,
        number: prNumber,
        prUrl: step.prUrl,
        prHost: step.prHost,
        ...(step.headSha !== undefined ? { headSha: step.headSha } : {}),
        startedAtSeq,
        fetchedAt: step.fetchedAt,
        storedAt: step.fetchedAt,
        fetchedPages: 1,
        complete: !step.page.hasMore,
        filesByPath,
        approxBytes: pageBytes,
      });
      totalBytes += pageBytes;
      evictIfNeeded();
      return;
    }

    // Only append the next contiguous page: a refresh can rebuild the cache
    // while an older request keeps paginating from an invalidated page.
    if (step.page.page !== existing.fetchedPages + 1) return;
    let addedBytes = 0;
    for (const file of step.page.files) {
      const prev = existing.filesByPath.get(file.path);
      addedBytes += approxFileBytes(file) - (prev ? approxFileBytes(prev) : 0);
    }
    if (existing.approxBytes + addedBytes > maxPrBytes) {
      // Drop the partial entry rather than keeping an incomplete map that
      // might misreport missing files on later lookups.
      deleteCached(cacheKey);
      return;
    }
    for (const file of step.page.files) {
      existing.filesByPath.set(file.path, file);
    }
    existing.approxBytes += addedBytes;
    totalBytes += addedBytes;
    existing.fetchedPages = step.page.page;
    existing.complete = !step.page.hasMore;
    existing.startedAtSeq = Math.max(existing.startedAtSeq, startedAtSeq);
    existing.storedAt = step.fetchedAt;
    cache.delete(cacheKey);
    cache.set(cacheKey, existing);
    evictIfNeeded();
  };

  const subscribeInflight = (
    key: string,
    entry: InflightStepEntry,
    signal: AbortSignal | undefined,
  ): Promise<InflightStepResult> =>
    new Promise<InflightStepResult>((resolve) => {
      entry.subscribers += 1;
      let settled = false;
      let left = false;

      function cleanup(): void {
        signal?.removeEventListener('abort', onAbort);
      }

      function finish(result: InflightStepResult): void {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      }

      function leave(disconnected: boolean): void {
        if (left) return;
        left = true;
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        if (
          disconnected &&
          entry.subscribers === 0 &&
          inflight.get(key) === entry
        ) {
          inflight.delete(key);
          entry.controller.abort();
        }
      }

      function onAbort(): void {
        leave(true);
        finish(abortedStepResult(now));
      }

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (result) => {
          leave(false);
          finish(result);
        },
        (error: unknown) => {
          leave(false);
          finish({
            kind: 'error',
            reason: 'failed',
            message: error instanceof Error ? error.message : String(error),
            fetchedAt: now(),
          });
        },
      );
    });

  const runCoalescedStep = (
    stepKey: string,
    cacheKey: string,
    rootKey: string,
    workspaceCwd: string,
    cwdRootKey: string,
    prNumber: number,
    runner: (signal: AbortSignal) => Promise<InflightStepResult>,
    signal: AbortSignal | undefined,
  ): Promise<InflightStepResult> => {
    const existing = inflight.get(stepKey);
    if (existing) return subscribeInflight(stepKey, existing, signal);

    const startedAtSeq = ++nextReqSeq;
    const controller = new AbortController();
    const entry: InflightStepEntry = {
      cacheKey,
      rootKey,
      workspaceCwd,
      cwdRootKey,
      number: prNumber,
      startedAtSeq,
      controller,
      subscribers: 0,
      invalidated: false,
      promise: Promise.resolve(abortedStepResult(now)),
    };
    inflight.set(stepKey, entry);
    entry.promise = Promise.resolve()
      .then(() => runner(controller.signal))
      .then(
        (result) => result,
        (error: unknown) => ({
          kind: 'error' as const,
          reason: 'failed' as const,
          message: error instanceof Error ? error.message : String(error),
          fetchedAt: now(),
        }),
      )
      .then((result) => {
        const stillActive = inflight.get(stepKey) === entry;
        if (stillActive) inflight.delete(stepKey);
        if (
          result.kind === 'ok' &&
          !entry.invalidated &&
          !controller.signal.aborted
        ) {
          upsertCachePage(
            cacheKey,
            rootKey,
            workspaceCwd,
            cwdRootKey,
            prNumber,
            startedAtSeq,
            result,
          );
        }
        return result;
      });
    return subscribeInflight(stepKey, entry, signal);
  };

  return {
    async getOrLoad(
      workspaceCwd,
      repo,
      prNumber,
      filePath,
      loader,
      getOptions,
    ): Promise<WorkspacePrFileDiffOutcome> {
      const rootKey = resolveRootKey(workspaceCwd);
      const cwdRootKey = resolveRootKey(
        getOptions?.effectiveCwd ?? workspaceCwd,
      );
      const cacheKey = makeCacheKey(
        rootKey,
        repo,
        prNumber,
        getOptions?.scopeKey,
      );
      const expectedHeadSha = getOptions?.headSha?.toLowerCase();
      const refresh = getOptions?.refresh === true;
      const signal = getOptions?.signal;

      let cached = readCached(cacheKey);
      if (refresh) {
        deleteCached(cacheKey);
        invalidateInflightForCacheKey(cacheKey);
        cached = undefined;
      } else if (
        cached !== undefined &&
        expectedHeadSha !== undefined &&
        cached.headSha?.toLowerCase() !== expectedHeadSha
      ) {
        // Bypass the cached entry for this request without evicting it yet:
        // a stale caller carrying an older headSha must not evict a valid
        // cache entry that already matches GitHub's latest head.
        cached = undefined;
      }

      if (cached !== undefined) {
        const hit = cached.filesByPath.get(filePath);
        if (hit) {
          return {
            kind: 'ok',
            prUrl: cached.prUrl,
            prHost: cached.prHost,
            ...(cached.headSha !== undefined
              ? { headSha: cached.headSha }
              : {}),
            file: hit,
            fetchedAt: cached.fetchedAt,
          };
        }
        if (cached.complete) {
          return {
            kind: 'error',
            reason: 'not_found',
            message: 'File was not found in this pull request.',
            fileNotFound: true,
            prHost: cached.prHost,
            fetchedAt: cached.fetchedAt,
          };
        }
      }

      const refreshTag = refresh ? `refresh:${++refreshSeq}` : 'shared';
      let prUrl = cached?.prUrl;
      let prHost = cached?.prHost;
      let headSha = cached?.headSha;
      let nextPage = cached ? cached.fetchedPages + 1 : 1;

      while (nextPage <= GITHUB_PR_FILE_DIFF_MAX_PAGES) {
        if (signal?.aborted) {
          return {
            kind: 'error',
            reason: 'failed',
            message: 'The GitHub request was aborted.',
            fetchedAt: now(),
          };
        }

        const pageToLoad = nextPage;
        const stepKey =
          pageToLoad === 1
            ? `${cacheKey}\u0000${refreshTag}\u0000${expectedHeadSha ?? ''}\u0000p1`
            : `${cacheKey}\u0000${refreshTag}\u0000${headSha ?? ''}\u0000p${pageToLoad}`;

        const step = await runCoalescedStep(
          stepKey,
          cacheKey,
          rootKey,
          workspaceCwd,
          cwdRootKey,
          prNumber,
          async (stepSignal): Promise<InflightStepResult> => {
            let resolvedUrl = prUrl;
            let resolvedHost = prHost;
            let resolvedHeadSha = headSha;
            if (pageToLoad === 1 || !resolvedUrl || !resolvedHost) {
              const resolved = await loader.resolveHead(stepSignal);
              if (resolved.kind === 'error') {
                return { ...resolved, fetchedAt: now() };
              }
              resolvedUrl = resolved.url;
              resolvedHost = resolved.host;
              resolvedHeadSha = resolved.headSha;
            }
            if (!resolvedUrl || !resolvedHost) {
              return {
                kind: 'error',
                reason: 'invalid_input',
                message: 'Pull request target is unavailable.',
                fetchedAt: now(),
              };
            }
            // Re-veto every page target, including cached/continuation pages:
            // a host allowlist or workspace remote change must block spawning
            // gh against the cached host even within the cache TTL.
            const hostAllowed =
              await loader.isResolvedHostAllowed(resolvedHost);
            if (!hostAllowed) {
              const currentCached = cache.get(cacheKey);
              if (
                currentCached !== undefined &&
                currentCached.prHost === resolvedHost
              ) {
                deleteCached(cacheKey);
              }
              return {
                kind: 'error',
                reason: 'invalid_input',
                message:
                  'pull request host is not configured for this workspace',
                hostDisallowed: true,
                fetchedAt: now(),
              };
            }
            if (
              expectedHeadSha !== undefined &&
              resolvedHeadSha !== undefined &&
              resolvedHeadSha.toLowerCase() !== expectedHeadSha
            ) {
              evictCachedUnlessMatches(cacheKey, resolvedUrl, resolvedHeadSha);
              return {
                kind: 'error',
                reason: 'head_mismatch',
                message:
                  'Pull request head commit changed while loading file diff.',
                fetchedAt: now(),
              };
            }

            const pageResult = await loader.fetchPage(
              resolvedUrl,
              pageToLoad,
              stepSignal,
            );
            if (pageResult.kind === 'error') {
              return { ...pageResult, fetchedAt: now() };
            }
            if (hasHeadShaConflict(resolvedHeadSha, pageResult.page)) {
              const observed = pageResult.page.observedBlobHeadSha;
              if (observed !== undefined) {
                evictCachedUnlessMatches(cacheKey, resolvedUrl, observed);
              } else {
                const currentCached = cache.get(cacheKey);
                if (
                  currentCached !== undefined &&
                  (resolvedHeadSha === undefined ||
                    currentCached.headSha === undefined ||
                    currentCached.headSha.toLowerCase() ===
                      resolvedHeadSha.toLowerCase())
                ) {
                  deleteCached(cacheKey);
                }
              }
              return {
                kind: 'error',
                reason: 'head_mismatch',
                message:
                  'Pull request head commit changed while loading file diff.',
                fetchedAt: now(),
              };
            }
            if (
              resolvedHeadSha !== undefined &&
              pageResult.page.observedBlobHeadSha === undefined
            ) {
              // Removed-only or blob-less pages cannot prove which commit head
              // they came from via blob_url; confirm the PR head once before
              // caching or returning so a concurrent push cannot be mislabeled.
              const confirm = await loader.resolveHead(stepSignal);
              if (confirm.kind === 'error') {
                return { ...confirm, fetchedAt: now() };
              }
              if (
                confirm.url !== resolvedUrl ||
                (confirm.headSha !== undefined &&
                  confirm.headSha.toLowerCase() !==
                    resolvedHeadSha.toLowerCase())
              ) {
                evictCachedUnlessMatches(
                  cacheKey,
                  confirm.url,
                  confirm.headSha,
                );
                return {
                  kind: 'error',
                  reason: 'head_mismatch',
                  message:
                    'Pull request head commit changed while loading file diff.',
                  fetchedAt: now(),
                };
              }
            }
            const effectiveHeadSha =
              resolvedHeadSha ?? pageResult.page.observedBlobHeadSha;
            return {
              kind: 'ok',
              prUrl: resolvedUrl,
              prHost: resolvedHost,
              ...(effectiveHeadSha !== undefined
                ? { headSha: effectiveHeadSha }
                : {}),
              page: pageResult.page,
              fetchedAt: now(),
            };
          },
          signal,
        );

        if (step.kind === 'error') {
          return step;
        }
        prUrl = step.prUrl;
        prHost = step.prHost;
        headSha = step.headSha;

        const match = step.page.files.find((f) => f.path === filePath);
        if (match) {
          return {
            kind: 'ok',
            prUrl: step.prUrl,
            prHost: step.prHost,
            ...(step.headSha !== undefined ? { headSha: step.headSha } : {}),
            file: match,
            fetchedAt: step.fetchedAt,
          };
        }
        if (!step.page.hasMore) {
          return {
            kind: 'error',
            reason: 'not_found',
            message: 'File was not found in this pull request.',
            fileNotFound: true,
            prHost: step.prHost,
            fetchedAt: step.fetchedAt,
          };
        }
        nextPage += 1;
      }

      return {
        kind: 'error',
        reason: 'not_found',
        message: 'File was not found in this pull request.',
        fileNotFound: true,
        ...(prHost !== undefined ? { prHost } : {}),
        fetchedAt: now(),
      };
    },

    invalidate(workspaceCwd, prNumber) {
      const rootKey = resolveRootKey(workspaceCwd);
      for (const [key, entry] of Array.from(cache.entries())) {
        if (
          (entry.rootKey === rootKey ||
            entry.workspaceCwd === workspaceCwd ||
            entry.cwdRootKey === rootKey) &&
          (prNumber === undefined || entry.number === prNumber)
        ) {
          deleteCached(key);
        }
      }
      for (const [key, entry] of Array.from(inflight.entries())) {
        if (
          (entry.rootKey === rootKey ||
            entry.workspaceCwd === workspaceCwd ||
            entry.cwdRootKey === rootKey) &&
          (prNumber === undefined || entry.number === prNumber)
        ) {
          entry.invalidated = true;
          inflight.delete(key);
        }
      }
    },
  };
}

export interface WorkspaceGitHubPrFileDiffRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  resolvePullRequestHead?: typeof resolveWorkspacePullRequestHead;
  fetchPullRequestFilesPage?: typeof fetchGitHubPullRequestFilesPage;
  cache?: WorkspacePrFileDiffCache;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  maxCacheTotalBytes?: number;
  now?: () => number;
}

function resolveTrustedRuntimeOrRespond(
  deps: WorkspaceGitHubPrFileDiffRouteDeps,
  req: Request,
  res: Response,
  route: string,
): WorkspaceRuntime | null {
  const runtime = resolveWorkspaceRuntimeFromParam(
    deps.workspaceRegistry,
    req,
    res,
  );
  if (!runtime) return null;
  if (!requireTrustedWorkspaceRuntime(runtime, res)) return null;
  try {
    runtime.generationGuard?.assertOpen();
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return null;
    deps.sendBridgeError(res, err, { route });
    return null;
  }
  if (res.writableEnded || res.destroyed) return null;
  return runtime;
}

function assertRuntimeOpenOrRespond(
  deps: WorkspaceGitHubPrFileDiffRouteDeps,
  runtime: WorkspaceRuntime,
  res: Response,
  route: string,
): boolean {
  try {
    runtime.generationGuard?.assertOpen();
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return false;
    deps.sendBridgeError(res, err, { route });
    return false;
  }
  return true;
}

function sendPrHostNotConfigured(res: Response): void {
  res.status(400).json({
    errorKind: 'parse_error',
    error: 'pull request host is not configured for this workspace',
    code: 'invalid_pr_reference',
    status: 400,
  });
}

export function registerWorkspaceGitHubPrFileDiffRoutes(
  app: Application,
  deps: WorkspaceGitHubPrFileDiffRouteDeps,
): void {
  const cache =
    deps.cache ??
    createWorkspacePrFileDiffCache({
      ...(deps.cacheTtlMs !== undefined ? { ttlMs: deps.cacheTtlMs } : {}),
      ...(deps.maxCacheEntries !== undefined
        ? { maxEntries: deps.maxCacheEntries }
        : {}),
      ...(deps.maxCacheTotalBytes !== undefined
        ? { maxTotalBytes: deps.maxCacheTotalBytes }
        : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
  const resolveHead =
    deps.resolvePullRequestHead ?? resolveWorkspacePullRequestHead;
  const fetchFilesPage =
    deps.fetchPullRequestFilesPage ?? fetchGitHubPullRequestFilesPage;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;

  app.get(
    '/workspaces/:workspace/github/prs/:number/files/diff',
    async (req, res) => {
      const route = 'GET /workspaces/:workspace/github/prs/:number/files/diff';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      applyReadHeaders(res);

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

      const rawPath = req.query['path'];
      if (!isValidGitHubPrFilePath(rawPath)) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: '`path` must be a valid repository-relative file path',
          code: 'invalid_pr_file_path',
          status: 400,
        });
        return;
      }
      const filePath = rawPath;

      const rawHeadSha = req.query['headSha'];
      let headSha: string | undefined;
      if (rawHeadSha !== undefined) {
        if (
          typeof rawHeadSha !== 'string' ||
          !FULL_COMMIT_SHA_RE.test(rawHeadSha)
        ) {
          res.status(400).json({
            errorKind: 'parse_error',
            error:
              '`headSha` must be a full 40- or 64-character hexadecimal commit SHA',
            code: 'invalid_pr_head_sha',
            status: 400,
          });
          return;
        }
        headSha = rawHeadSha.toLowerCase();
      }

      const refresh =
        req.query['refresh'] === '1' || req.query['refresh'] === 'true';

      const rawRepo = req.query['repo'];
      let repoSlug: string | undefined;
      if (rawRepo !== undefined) {
        if (typeof rawRepo !== 'string' || !isSafeGhRepoArg(rawRepo)) {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'repo must be a valid [host/]owner/repo slug',
            code: 'invalid_pr_reference',
            status: 400,
          });
          return;
        }
        repoSlug = rawRepo;
      }
      const repo =
        repoSlug === undefined
          ? undefined
          : (canonicalGhRepoArg(repoSlug) ?? repoSlug);

      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (cwd === undefined) return;

      const env = runtime.env.effectiveEnv ?? {};
      const hostProblem = await repoSelectorHostProblem(
        repoSlug,
        cwd,
        env,
        isAllowedHost,
      );
      if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
      if (hostProblem !== undefined) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: hostProblem,
          code: 'invalid_pr_reference',
          status: 400,
        });
        return;
      }

      const abortScope = createRequestAbortScope(res);
      try {
        const scopeKey = `${findGitRoot(cwd) ?? cwd}\u0000${envFingerprintForGh(env)}`;
        const outcome = await cache.getOrLoad(
          runtime.workspaceCwd,
          repo,
          prNumber,
          filePath,
          {
            resolveHead: (signal) =>
              resolveHead(cwd, prNumber, {
                ...(repo !== undefined ? { repo } : {}),
                env,
                signal,
              }),
            isResolvedHostAllowed: (host) => isAllowedHost(host, cwd, env),
            fetchPage: (prUrl, page, signal) =>
              fetchFilesPage(prUrl, cwd, { page, env, signal }),
          },
          {
            ...(headSha !== undefined ? { headSha } : {}),
            refresh,
            signal: abortScope.signal,
            scopeKey,
            effectiveCwd: cwd,
          },
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();

        if (outcome.kind === 'error') {
          if (outcome.hostDisallowed) {
            sendPrHostNotConfigured(res);
            return;
          }
          if (outcome.fileNotFound) {
            if (outcome.prHost !== undefined) {
              const hostAllowed = await isAllowedHost(outcome.prHost, cwd, env);
              if (
                abortScope.signal.aborted ||
                res.writableEnded ||
                res.destroyed
              ) {
                return;
              }
              runtime.generationGuard?.assertOpen();
              if (!hostAllowed) {
                sendPrHostNotConfigured(res);
                return;
              }
            }
            res.status(404).json({
              error: outcome.message,
              code: 'pr_file_not_found',
              retryable: false,
            });
            return;
          }
          debugLogger.debug('GitHub PR file diff failed', {
            workspaceCwd: runtime.workspaceCwd,
            prNumber,
            filePath,
            reason: outcome.reason,
            message: outcome.message,
          });
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              { binary: outcome.binary, isMutation: false },
            ),
          );
          return;
        }

        if (!(await isAllowedHost(outcome.prHost, cwd, env))) {
          if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
            return;
          }
          runtime.generationGuard?.assertOpen();
          sendPrHostNotConfigured(res);
          return;
        }
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();

        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          prNumber,
          ...(outcome.headSha !== undefined
            ? { headSha: outcome.headSha }
            : {}),
          fetchedAt: outcome.fetchedAt,
          file: outcome.file,
        });
      } catch (err) {
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      } finally {
        abortScope.dispose();
      }
    },
  );
}
