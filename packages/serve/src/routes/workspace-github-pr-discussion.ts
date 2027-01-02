/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { parseGitHubPullRequestTarget } from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import {
  createGitHubPullRequestComment,
  fetchWorkspaceGitHubPullRequestDiscussion,
  isValidGitHubDiscussionCursor,
  validateGitHubPullRequestCommentBody,
  type FetchGitHubPullRequestDiscussionResult,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion.js';
import { resolveWorkspacePullRequestUrl } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import {
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  fetchRemoteWebUrl,
  ghRepoArgHost,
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
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import {
  createRequestAbortScope,
  mapActionFailureToHttp,
  parsePrNumberParam,
  sendActionError,
} from './session-pr-actions-route.js';
import { applyReadHeaders } from './workspace-file-read.js';
import {
  envFingerprintForGh,
  isRuntimeCommitAllowed,
  repositoryScopeStillCurrent,
  resolveWorkspacePrRepositoryScope,
  sendJsonWithWeakEtag,
} from './workspace-github-prs.js';

const debugLogger = createDebugLogger('GITHUB_PR_DISCUSSION');

export const WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY =
  'workspace_github_pr_discussion' as const;

export const WORKSPACE_PR_DISCUSSION_CACHE_TTL_MS = 30_000;
export const WORKSPACE_PR_DISCUSSION_CACHE_STALE_TTL_MS = 300_000;
export const WORKSPACE_PR_DISCUSSION_CACHE_MAX_ENTRIES = 64;

const COMMENT_ALLOWED_KEYS = new Set(['body', 'repo', 'cwd', 'sessionId']);
const REPOSITORY_CHANGED_CODE = 'github_repository_changed';
const REPOSITORY_CHANGED_MESSAGE =
  'The repository changed during the request. Reload the pull request and try again.';

type RepositoryTargetCheck =
  | { kind: 'current' }
  | { kind: 'changed' }
  | {
      kind: 'error';
      error: Extract<FetchGitHubPullRequestDiscussionResult, { kind: 'error' }>;
    };

function sameGitHubPrTarget(
  expectedUrl: string,
  actualUrl: string,
  prNumber: number,
): boolean {
  const expected = parseGitHubPullRequestTarget(expectedUrl);
  const actual = parseGitHubPullRequestTarget(actualUrl);
  return Boolean(
    expected &&
      actual &&
      expected.number === prNumber &&
      actual.number === prNumber &&
      canonicalGhRepoHost(expected.host) === canonicalGhRepoHost(actual.host) &&
      expected.owner.toLowerCase() === actual.owner.toLowerCase() &&
      expected.repo.toLowerCase() === actual.repo.toLowerCase(),
  );
}

export interface WorkspacePrDiscussionCachedOutcome {
  result: FetchGitHubPullRequestDiscussionResult;
  fetchedAt: number;
}

export interface WorkspacePrDiscussionCacheOptions {
  ttlMs?: number;
  staleTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
  isRuntimeActive?: (runtime: WorkspaceRuntime) => boolean;
}

export interface WorkspacePrDiscussionCache {
  get(
    workspaceCwd: string,
    repo: string | undefined,
    prNumber: number,
    before?: string,
    scopeKey?: string,
  ): WorkspacePrDiscussionCachedOutcome | undefined;
  getOrLoad(
    workspaceCwd: string,
    repo: string | undefined,
    prNumber: number,
    before: string | undefined,
    loader: (
      signal: AbortSignal,
    ) => Promise<FetchGitHubPullRequestDiscussionResult>,
    options?: {
      refresh?: boolean;
      signal?: AbortSignal;
      scopeKey?: string;
      canCommit?: () => boolean;
      runtime?: WorkspaceRuntime;
    },
  ): Promise<WorkspacePrDiscussionCachedOutcome>;
  invalidate(workspaceCwd: string, prNumber?: number): void;
}

interface CachedDiscussionEntry {
  rootKey: string;
  number: number;
  runtime?: WorkspaceRuntime;
  outcome: WorkspacePrDiscussionCachedOutcome;
  storedAt: number;
}

interface InflightDiscussionEntry {
  rootKey: string;
  number: number;
  runtime?: WorkspaceRuntime;
  controller: AbortController;
  subscribers: number;
  background: boolean;
  promise: Promise<WorkspacePrDiscussionCachedOutcome>;
}

function abortedDiscussionOutcome(
  now: () => number,
): WorkspacePrDiscussionCachedOutcome {
  return {
    result: {
      kind: 'error',
      reason: 'failed',
      message: 'The GitHub request was aborted.',
    },
    fetchedAt: now(),
  };
}

export function createWorkspacePrDiscussionCache(
  options: WorkspacePrDiscussionCacheOptions = {},
): WorkspacePrDiscussionCache {
  const ttlMs = Math.max(
    0,
    options.ttlMs ?? WORKSPACE_PR_DISCUSSION_CACHE_TTL_MS,
  );
  const staleTtlMs = Math.max(
    0,
    options.staleTtlMs ??
      (ttlMs === 0 ? 0 : WORKSPACE_PR_DISCUSSION_CACHE_STALE_TTL_MS),
  );
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? WORKSPACE_PR_DISCUSSION_CACHE_MAX_ENTRIES),
  );
  const now = options.now ?? (() => Date.now());
  const isRuntimeActive = options.isRuntimeActive;
  const cache = new Map<string, CachedDiscussionEntry>();
  const inflight = new Map<string, InflightDiscussionEntry>();
  const entryRuntimeUsable = (runtime: WorkspaceRuntime | undefined): boolean =>
    runtime === undefined ||
    isRuntimeActive === undefined ||
    isRuntimeActive(runtime);

  const resolveRootKey = (workspaceCwd: string): string =>
    findGitRoot(workspaceCwd) ?? workspaceCwd;

  const makeKey = (
    rootKey: string,
    repo: string | undefined,
    prNumber: number,
    before: string | undefined,
    scopeKey?: string,
  ): string =>
    `${rootKey}\u0000${scopeKey ?? ''}\u0000${repo ?? ''}\u0000${prNumber}\u0000${before ?? ''}`;

  const readCachedState = (
    key: string,
  ):
    | { state: 'fresh' | 'stale'; outcome: WorkspacePrDiscussionCachedOutcome }
    | undefined => {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (!entryRuntimeUsable(entry.runtime)) {
      cache.delete(key);
      return undefined;
    }
    const age = now() - entry.storedAt;
    if (age < ttlMs) {
      cache.delete(key);
      cache.set(key, entry);
      return { state: 'fresh', outcome: entry.outcome };
    }
    if (staleTtlMs > 0 && age < ttlMs + staleTtlMs) {
      cache.delete(key);
      cache.set(key, entry);
      return { state: 'stale', outcome: entry.outcome };
    }
    cache.delete(key);
    return undefined;
  };

  const storeCached = (
    key: string,
    rootKey: string,
    prNumber: number,
    runtime: WorkspaceRuntime | undefined,
    outcome: WorkspacePrDiscussionCachedOutcome,
  ): void => {
    if (ttlMs === 0 && staleTtlMs === 0) return;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, {
      rootKey,
      number: prNumber,
      runtime,
      outcome,
      storedAt: outcome.fetchedAt,
    });
    while (cache.size > maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  };

  const startInflight = (
    key: string,
    rootKey: string,
    prNumber: number,
    runtime: WorkspaceRuntime | undefined,
    loader: (
      signal: AbortSignal,
    ) => Promise<FetchGitHubPullRequestDiscussionResult>,
    background: boolean,
    canCommit?: () => boolean,
  ): InflightDiscussionEntry => {
    const controller = new AbortController();
    const entry: InflightDiscussionEntry = {
      rootKey,
      number: prNumber,
      runtime,
      controller,
      subscribers: 0,
      background,
      promise: Promise.resolve(abortedDiscussionOutcome(now)),
    };
    inflight.set(key, entry);
    entry.promise = Promise.resolve()
      .then(() => loader(controller.signal))
      .then(
        (result) => result,
        (error: unknown) => ({
          kind: 'error' as const,
          reason: 'failed' as const,
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      .then((result) => {
        const fetchedAt = now();
        if (inflight.get(key) === entry) {
          inflight.delete(key);
          if (
            result.kind === 'ok' &&
            !controller.signal.aborted &&
            (canCommit === undefined || canCommit())
          ) {
            storeCached(key, rootKey, prNumber, runtime, { result, fetchedAt });
          }
        }
        return { result, fetchedAt };
      });
    return entry;
  };

  const subscribe = (
    key: string,
    entry: InflightDiscussionEntry,
    signal: AbortSignal | undefined,
  ): Promise<WorkspacePrDiscussionCachedOutcome> =>
    new Promise<WorkspacePrDiscussionCachedOutcome>((resolve) => {
      entry.subscribers += 1;
      let settled = false;

      function cleanup(): void {
        signal?.removeEventListener('abort', onAbort);
      }

      function finish(outcome: WorkspacePrDiscussionCachedOutcome): void {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      }

      function leave(disconnected: boolean): void {
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        if (
          disconnected &&
          !entry.background &&
          entry.subscribers === 0 &&
          inflight.get(key) === entry
        ) {
          inflight.delete(key);
          entry.controller.abort();
        }
      }

      function onAbort(): void {
        leave(true);
        finish(abortedDiscussionOutcome(now));
      }

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (outcome) => {
          leave(false);
          finish(outcome);
        },
        (error: unknown) => {
          leave(false);
          finish({
            result: {
              kind: 'error',
              reason: 'failed',
              message: error instanceof Error ? error.message : String(error),
            },
            fetchedAt: now(),
          });
        },
      );
    });

  return {
    get(workspaceCwd, repo, prNumber, before, scopeKey) {
      const rootKey = resolveRootKey(workspaceCwd);
      const cached = readCachedState(
        makeKey(rootKey, repo, prNumber, before, scopeKey),
      );
      return cached?.state === 'fresh' ? cached.outcome : undefined;
    },

    getOrLoad(workspaceCwd, repo, prNumber, before, loader, getOptions) {
      const rootKey = resolveRootKey(workspaceCwd);
      const key = makeKey(
        rootKey,
        repo,
        prNumber,
        before,
        getOptions?.scopeKey,
      );
      const refresh = getOptions?.refresh === true;
      const existingEntry = inflight.get(key);
      const existing =
        existingEntry && entryRuntimeUsable(existingEntry.runtime)
          ? existingEntry
          : undefined;
      if (existing) {
        if (!existing.background || refresh) {
          return subscribe(key, existing, getOptions?.signal);
        }
        const cached = readCachedState(key);
        if (cached) return Promise.resolve(cached.outcome);
        return subscribe(key, existing, getOptions?.signal);
      }
      if (!refresh) {
        const cached = readCachedState(key);
        if (cached?.state === 'fresh') return Promise.resolve(cached.outcome);
        if (cached?.state === 'stale') {
          if (getOptions?.canCommit === undefined || getOptions.canCommit()) {
            startInflight(
              key,
              rootKey,
              prNumber,
              getOptions?.runtime,
              loader,
              true,
              getOptions?.canCommit,
            );
          }
          return Promise.resolve(cached.outcome);
        }
      }

      const entry = startInflight(
        key,
        rootKey,
        prNumber,
        getOptions?.runtime,
        loader,
        false,
        getOptions?.canCommit,
      );
      return subscribe(key, entry, getOptions?.signal);
    },

    invalidate(workspaceCwd, prNumber) {
      const rootKey = resolveRootKey(workspaceCwd);
      for (const [key, entry] of Array.from(cache.entries())) {
        if (
          entry.rootKey === rootKey &&
          (prNumber === undefined || entry.number === prNumber)
        ) {
          cache.delete(key);
        }
      }
      for (const [key, entry] of Array.from(inflight.entries())) {
        if (
          entry.rootKey === rootKey &&
          (prNumber === undefined || entry.number === prNumber)
        ) {
          inflight.delete(key);
          if (entry.background) {
            entry.controller.abort();
          }
        }
      }
    },
  };
}

export interface WorkspaceGitHubPrDiscussionRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  fetchWorkspaceDiscussion?: typeof fetchWorkspaceGitHubPullRequestDiscussion;
  resolvePullRequestUrl?: typeof resolveWorkspacePullRequestUrl;
  createComment?: typeof createGitHubPullRequestComment;
  onPrMutated?: (workspaceCwd: string, prNumber: number) => void;
  cache?: WorkspacePrDiscussionCache;
  cacheTtlMs?: number;
  cacheStaleTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}

function resolveTrustedRuntimeOrRespond(
  deps: WorkspaceGitHubPrDiscussionRouteDeps,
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
  deps: WorkspaceGitHubPrDiscussionRouteDeps,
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

/**
 * Shared repo-selector host gate for both routes. A hostless slug resolves
 * against the workspace remote, so it is only safe when that remote is
 * github.com; otherwise the caller must qualify the host explicitly.
 */
export async function repoSelectorHostProblem(
  repoSlug: string | undefined,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  isAllowedHost: typeof isAllowedPrSelectorHost,
): Promise<string | undefined> {
  if (repoSlug === undefined) return undefined;
  const repoHost = ghRepoArgHost(repoSlug);
  if (repoHost !== undefined) {
    return (await isAllowedHost(repoHost, cwd, env))
      ? undefined
      : 'pull request host is not configured for this workspace';
  }
  if (env?.['GH_HOST']?.trim()) return undefined;
  const remoteUrl = await fetchRemoteWebUrl(cwd, env);
  let remoteHost: string | undefined;
  if (remoteUrl !== undefined) {
    try {
      remoteHost = canonicalGhRepoHost(new URL(remoteUrl).host);
    } catch {
      remoteHost = undefined;
    }
  }
  return remoteHost !== undefined && remoteHost !== 'github.com'
    ? 'repo must include the workspace host when the workspace remote is not github.com'
    : undefined;
}

function parseOptionalSelectorString(
  bodyValue: unknown,
  queryValue: unknown,
): { kind: 'ok'; value?: string } | { kind: 'invalid' } | { kind: 'conflict' } {
  if (bodyValue !== undefined) {
    if (typeof bodyValue !== 'string' || bodyValue.length === 0) {
      return { kind: 'invalid' };
    }
    if (queryValue !== undefined && queryValue !== bodyValue) {
      return { kind: 'conflict' };
    }
    return { kind: 'ok', value: bodyValue };
  }
  if (queryValue === undefined) return { kind: 'ok' };
  if (typeof queryValue !== 'string' || queryValue.length === 0) {
    return { kind: 'invalid' };
  }
  return { kind: 'ok', value: queryValue };
}

export function registerWorkspaceGitHubPrDiscussionRoutes(
  app: Application,
  deps: WorkspaceGitHubPrDiscussionRouteDeps,
): void {
  const cache =
    deps.cache ??
    createWorkspacePrDiscussionCache({
      isRuntimeActive: (runtime) =>
        isRuntimeCommitAllowed(deps.workspaceRegistry, runtime),
      ...(deps.cacheTtlMs !== undefined ? { ttlMs: deps.cacheTtlMs } : {}),
      ...(deps.cacheStaleTtlMs !== undefined
        ? { staleTtlMs: deps.cacheStaleTtlMs }
        : {}),
      ...(deps.maxCacheEntries !== undefined
        ? { maxEntries: deps.maxCacheEntries }
        : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
  const fetchWorkspaceDiscussion =
    deps.fetchWorkspaceDiscussion ?? fetchWorkspaceGitHubPullRequestDiscussion;
  const resolvePullRequestUrl =
    deps.resolvePullRequestUrl ?? resolveWorkspacePullRequestUrl;
  const createComment = deps.createComment ?? createGitHubPullRequestComment;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;

  app.get(
    '/workspaces/:workspace/github/prs/:number/discussion',
    async (req, res) => {
      const route = 'GET /workspaces/:workspace/github/prs/:number/discussion';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      applyReadHeaders(res);

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

      const refresh =
        req.query['refresh'] === '1' || req.query['refresh'] === 'true';

      const rawBefore = req.query['before'];
      let before: string | undefined;
      if (rawBefore !== undefined) {
        if (!isValidGitHubDiscussionCursor(rawBefore)) {
          res.status(400).json({
            errorKind: 'parse_error',
            error: '`before` must be a valid non-empty GraphQL cursor',
            code: 'invalid_pr_discussion_cursor',
            status: 400,
          });
          return;
        }
        before = rawBefore;
      }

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
        { materialize: false },
      );
      if (cwd === undefined) return;

      const hostProblem = await repoSelectorHostProblem(
        repoSlug,
        cwd,
        runtime.env.effectiveEnv,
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
        const env = runtime.env.effectiveEnv ?? {};
        const repoScope = await resolveWorkspacePrRepositoryScope(
          cwd,
          repo,
          runtime.env.effectiveEnv,
        );
        if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
        const scopeKey = `${findGitRoot(cwd) ?? cwd}\u0000${envFingerprintForGh(env)}\u0000${repoScope ?? ''}`;
        const canCommit = (): boolean =>
          isRuntimeCommitAllowed(deps.workspaceRegistry, runtime);
        const repositoryChangedResult: FetchGitHubPullRequestDiscussionResult =
          {
            kind: 'error',
            reason: 'failed',
            message: REPOSITORY_CHANGED_MESSAGE,
          };
        const localScopeStable = async (): Promise<boolean> => {
          // Unresolved scopes are re-probed through gh in checkRepositoryScope
          // after the load instead of being resolved from local config here.
          if (
            repo !== undefined ||
            repoScope?.startsWith('unresolved:') === true
          ) {
            return true;
          }
          return repositoryScopeStillCurrent(
            cwd,
            repoScope,
            runtime.env.effectiveEnv,
          );
        };
        const checkRepositoryScope = async (
          discussionUrl: string,
          signal: AbortSignal,
        ): Promise<RepositoryTargetCheck> => {
          if (repo !== undefined) return { kind: 'current' };
          if (repoScope?.startsWith('unresolved:') === true) {
            if (signal.aborted || !canCommit()) return { kind: 'changed' };
            const resolved = await resolvePullRequestUrl(cwd, prNumber, {
              env,
              signal,
            });
            if (resolved.kind === 'error') {
              return {
                kind: 'error',
                error: {
                  kind: 'error',
                  reason: resolved.reason,
                  message: resolved.message,
                  ...(resolved.binary !== undefined
                    ? { binary: resolved.binary }
                    : {}),
                },
              };
            }
            return sameGitHubPrTarget(discussionUrl, resolved.url, prNumber)
              ? { kind: 'current' }
              : { kind: 'changed' };
          }
          return (await repositoryScopeStillCurrent(
            cwd,
            repoScope,
            runtime.env.effectiveEnv,
          ))
            ? { kind: 'current' }
            : { kind: 'changed' };
        };
        const sendRepositoryScopeChanged = (): void => {
          sendActionError(res, {
            status: 409,
            code: REPOSITORY_CHANGED_CODE,
            message: REPOSITORY_CHANGED_MESSAGE,
            retryable: true,
          });
        };
        const sendRepositoryCheckError = (
          error: Extract<
            FetchGitHubPullRequestDiscussionResult,
            { kind: 'error' }
          >,
        ): void => {
          sendActionError(
            res,
            mapActionFailureToHttp(
              error.reason,
              error.message,
              runtime.workspaceCwd,
              { binary: error.binary, isMutation: false },
            ),
          );
        };
        const outcome = await cache.getOrLoad(
          runtime.workspaceCwd,
          repo,
          prNumber,
          before,
          async (signal) => {
            const fetched = await fetchWorkspaceDiscussion(cwd, prNumber, {
              isResolvedHostAllowed: (host) =>
                isAllowedHost(host, cwd, runtime.env.effectiveEnv),
              ...(repo !== undefined ? { repo } : {}),
              ...(before !== undefined ? { before } : {}),
              env,
              signal,
            });
            if (fetched.kind !== 'ok') return fetched;
            if (!(await localScopeStable())) {
              return repositoryChangedResult;
            }
            return fetched;
          },
          { refresh, signal: abortScope.signal, scopeKey, canCommit, runtime },
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (!canCommit()) {
          sendWorkspaceRuntimeUnavailable(res);
          return;
        }
        if (outcome.result.kind === 'error') {
          debugLogger.debug('GitHub PR discussion failed', {
            workspaceCwd: runtime.workspaceCwd,
            prNumber,
            reason: outcome.result.reason,
            message: outcome.result.message,
          });
          if (outcome.result.message === REPOSITORY_CHANGED_MESSAGE) {
            sendRepositoryScopeChanged();
            return;
          }
          sendRepositoryCheckError(outcome.result);
          return;
        }

        const discussion = outcome.result.discussion;
        let discussionHost: string | undefined;
        try {
          discussionHost = canonicalGhRepoHost(new URL(discussion.url).host);
        } catch {
          discussionHost = undefined;
        }
        if (
          discussionHost === undefined ||
          !(await isAllowedHost(discussionHost, cwd, runtime.env.effectiveEnv))
        ) {
          if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
            return;
          }
          runtime.generationGuard?.assertOpen();
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'pull request host is not configured for this workspace',
            code: 'invalid_pr_reference',
            status: 400,
          });
          return;
        }
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        const scopeCheck = await checkRepositoryScope(
          discussion.url,
          abortScope.signal,
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (!canCommit()) {
          sendWorkspaceRuntimeUnavailable(res);
          return;
        }
        if (scopeCheck.kind === 'error') {
          sendRepositoryCheckError(scopeCheck.error);
          return;
        }
        if (scopeCheck.kind === 'changed') {
          sendRepositoryScopeChanged();
          return;
        }
        sendJsonWithWeakEtag(req, res, {
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          fetchedAt: outcome.fetchedAt,
          discussion,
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

  app.post(
    '/workspaces/:workspace/github/prs/:number/comments',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/:number/comments';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

      if (
        typeof req.body !== 'object' ||
        req.body === null ||
        Array.isArray(req.body)
      ) {
        res.status(400).json({
          error: 'Request body must be a JSON object',
          code: 'invalid_pr_action',
        });
        return;
      }
      const rawBody = req.body as Record<string, unknown>;
      const unknownKeys = Object.keys(rawBody).filter(
        (key) => !COMMENT_ALLOWED_KEYS.has(key),
      );
      if (unknownKeys.length > 0) {
        res.status(400).json({
          error: `Unknown fields in request body: ${unknownKeys.join(', ')}`,
          code: 'invalid_pr_action',
        });
        return;
      }

      const bodyCheck = validateGitHubPullRequestCommentBody(rawBody['body']);
      if (bodyCheck.kind === 'error') {
        res.status(400).json({
          error: bodyCheck.message,
          code: 'invalid_pr_action',
        });
        return;
      }

      const repoParsed = parseOptionalSelectorString(
        rawBody['repo'],
        req.query['repo'],
      );
      if (repoParsed.kind !== 'ok') {
        res.status(400).json({
          error:
            repoParsed.kind === 'conflict'
              ? '`repo` in body conflicts with query parameter'
              : 'repo must be a non-empty [host/]owner/repo slug',
          code: 'invalid_pr_reference',
        });
        return;
      }
      const repoSlug = repoParsed.value;
      if (repoSlug !== undefined && !isSafeGhRepoArg(repoSlug)) {
        res.status(400).json({
          error: 'repo must be a valid [host/]owner/repo slug',
          code: 'invalid_pr_reference',
        });
        return;
      }

      const cwdParsed = parseOptionalSelectorString(
        rawBody['cwd'],
        req.query['cwd'],
      );
      if (cwdParsed.kind !== 'ok') {
        res.status(400).json({
          error: 'invalid_cwd',
          message:
            cwdParsed.kind === 'conflict'
              ? '`cwd` in body conflicts with query parameter'
              : 'The supplied cwd is invalid or outside the workspace',
        });
        return;
      }

      const sessionParsed = parseOptionalSelectorString(
        rawBody['sessionId'],
        req.query['sessionId'],
      );
      if (sessionParsed.kind !== 'ok') {
        res.status(400).json({
          error:
            sessionParsed.kind === 'conflict'
              ? '`sessionId` in body conflicts with query parameter'
              : '`sessionId` must be a non-empty string',
          code: 'invalid_pr_action',
        });
        return;
      }

      const reqForCwd =
        rawBody['cwd'] !== undefined || rawBody['sessionId'] !== undefined
          ? (Object.create(req, {
              query: {
                value: {
                  ...req.query,
                  ...(cwdParsed.value !== undefined
                    ? { cwd: cwdParsed.value }
                    : {}),
                  ...(sessionParsed.value !== undefined
                    ? { sessionId: sessionParsed.value }
                    : {}),
                },
                enumerable: true,
                configurable: true,
              },
            }) as Request)
          : req;

      const abortScope = createRequestAbortScope(res);
      try {
        const cwd = await resolveSessionManagedGitCwdForRoute(
          reqForCwd,
          res,
          runtime,
          route,
          deps.sendBridgeError,
          { materialize: false },
        );
        if (cwd === undefined) return;
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }

        const env = runtime.env.effectiveEnv;
        const hostProblem = await repoSelectorHostProblem(
          repoSlug,
          cwd,
          env,
          isAllowedHost,
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
        if (hostProblem !== undefined) {
          res.status(400).json({
            error: hostProblem,
            code: 'invalid_pr_reference',
          });
          return;
        }
        const canonicalRepo =
          repoSlug === undefined
            ? undefined
            : (canonicalGhRepoArg(repoSlug) ?? repoSlug);

        const resolved = await resolvePullRequestUrl(cwd, prNumber, {
          ...(canonicalRepo !== undefined ? { repo: canonicalRepo } : {}),
          env,
          signal: abortScope.signal,
        });
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
        if (resolved.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              resolved.reason,
              resolved.message,
              runtime.workspaceCwd,
              {
                ...(resolved.binary !== undefined
                  ? { binary: resolved.binary }
                  : {}),
                isMutation: false,
              },
            ),
          );
          return;
        }

        const target = parseGitHubPullRequestTarget(resolved.url);
        if (!target || target.number !== prNumber) {
          sendActionError(
            res,
            mapActionFailureToHttp(
              'failed',
              'GitHub returned an invalid pull request URL.',
              runtime.workspaceCwd,
              { isMutation: false },
            ),
          );
          return;
        }

        const allowed = await isAllowedHost(target.host, cwd, env);
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
        if (!allowed) {
          res.status(400).json({
            error: 'pull request host is not configured for this workspace',
            code: 'invalid_pr_reference',
          });
          return;
        }

        const outcome = await createComment(resolved.url, cwd, {
          body: bodyCheck.body,
          env,
          signal: abortScope.signal,
        });
        if (outcome.kind === 'ok') {
          cache.invalidate(runtime.workspaceCwd, prNumber);
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
        }
        if (res.writableEnded || res.destroyed) return;
        if (outcome.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              {
                ...(outcome.binary !== undefined
                  ? { binary: outcome.binary }
                  : {}),
                isMutation: true,
              },
            ),
          );
          return;
        }

        res.status(201).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          prNumber,
          comment: outcome.comment,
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
