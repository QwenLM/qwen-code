/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  fetchWorkspaceGitHubPullRequestDecision,
  type FetchGitHubPullRequestDecisionResult,
  type GitHubPullRequestDecision,
} from '@qwen-code/qwen-code-core/utils/github-pr-decision.js';
import { parseGitHubPullRequestTarget } from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import { resolveWorkspacePullRequestUrl } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import {
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  ghRepoArgHost,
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
  automationReportsMatchDecisionHead,
  envFingerprintForGh,
  isRuntimeCommitAllowed,
  repositoryScopeStillCurrent,
  resolveWorkspacePrRepositoryScope,
  runtimeScopeKey,
  sanitizeGitHubPrErrorMessage,
  sendJsonWithWeakEtag,
} from './workspace-github-prs.js';

const debugLogger = createDebugLogger('GITHUB_PR_DECISION');
const REPOSITORY_CHANGED_CODE = 'github_repository_changed';
const REPOSITORY_CHANGED_MESSAGE =
  'The repository changed during the request. Reload the pull request and try again.';

type RepositoryTargetCheck =
  | { kind: 'current' }
  | { kind: 'changed' }
  | {
      kind: 'error';
      error: Extract<FetchGitHubPullRequestDecisionResult, { kind: 'error' }>;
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

export const WORKSPACE_GITHUB_PR_DECISION_CAPABILITY =
  'workspace_github_pr_decision' as const;

export const WORKSPACE_PR_DECISION_CACHE_TTL_MS = 30_000;
export const WORKSPACE_PR_DECISION_CACHE_STALE_TTL_MS = 300_000;
export const WORKSPACE_PR_DECISION_CACHE_MAX_ENTRIES = 64;

export interface WorkspacePrDecisionCachedOutcome {
  result: FetchGitHubPullRequestDecisionResult;
  fetchedAt: number;
  /** True when this outcome was served from the stale-while-revalidate window. */
  stale?: boolean;
}

export interface WorkspacePrDecisionCacheOptions {
  ttlMs?: number;
  staleTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
  isRuntimeActive?: (runtime: WorkspaceRuntime) => boolean;
}

export interface WorkspacePrDecisionCache {
  get(
    workspaceCwd: string,
    repo: string | undefined,
    prNumber: number,
    scopeKey?: string,
  ): WorkspacePrDecisionCachedOutcome | undefined;
  getOrLoad(
    workspaceCwd: string,
    repo: string | undefined,
    prNumber: number,
    loader: (
      signal: AbortSignal,
    ) => Promise<FetchGitHubPullRequestDecisionResult>,
    options?: {
      refresh?: boolean;
      signal?: AbortSignal;
      scopeKey?: string;
      canCommit?: () => boolean;
      runtime?: WorkspaceRuntime;
    },
  ): Promise<WorkspacePrDecisionCachedOutcome>;
  invalidate(workspaceCwd: string, prNumber?: number): void;
}

interface CachedDecisionEntry {
  rootKey: string;
  number: number;
  runtime?: WorkspaceRuntime;
  outcome: WorkspacePrDecisionCachedOutcome;
  storedAt: number;
}

interface InflightDecisionEntry {
  rootKey: string;
  number: number;
  runtime?: WorkspaceRuntime;
  controller: AbortController;
  subscribers: number;
  background: boolean;
  promise: Promise<WorkspacePrDecisionCachedOutcome>;
}

function abortedDecisionOutcome(
  now: () => number,
): WorkspacePrDecisionCachedOutcome {
  return {
    result: {
      kind: 'error',
      reason: 'failed',
      message: 'The GitHub request was aborted.',
    },
    fetchedAt: now(),
  };
}

export function createWorkspacePrDecisionCache(
  options: WorkspacePrDecisionCacheOptions = {},
): WorkspacePrDecisionCache {
  const ttlMs = Math.max(
    0,
    options.ttlMs ?? WORKSPACE_PR_DECISION_CACHE_TTL_MS,
  );
  const staleTtlMs = Math.max(
    0,
    options.staleTtlMs ??
      (ttlMs === 0 ? 0 : WORKSPACE_PR_DECISION_CACHE_STALE_TTL_MS),
  );
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? WORKSPACE_PR_DECISION_CACHE_MAX_ENTRIES),
  );
  const now = options.now ?? (() => Date.now());
  const isRuntimeActive = options.isRuntimeActive;
  const cache = new Map<string, CachedDecisionEntry>();
  const inflight = new Map<string, InflightDecisionEntry>();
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
    scopeKey?: string,
  ): string =>
    `${rootKey}\u0000${scopeKey ?? ''}\u0000${repo ?? ''}\u0000${prNumber}`;

  const readCachedState = (
    key: string,
  ):
    | { state: 'fresh' | 'stale'; outcome: WorkspacePrDecisionCachedOutcome }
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
    outcome: WorkspacePrDecisionCachedOutcome,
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
    ) => Promise<FetchGitHubPullRequestDecisionResult>,
    background: boolean,
    canCommit?: () => boolean,
  ): InflightDecisionEntry => {
    const controller = new AbortController();
    const entry: InflightDecisionEntry = {
      rootKey,
      number: prNumber,
      runtime,
      controller,
      subscribers: 0,
      background,
      promise: Promise.resolve(abortedDecisionOutcome(now)),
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
    entry: InflightDecisionEntry,
    signal: AbortSignal | undefined,
  ): Promise<WorkspacePrDecisionCachedOutcome> =>
    new Promise<WorkspacePrDecisionCachedOutcome>((resolve) => {
      entry.subscribers += 1;
      let settled = false;

      function cleanup(): void {
        signal?.removeEventListener('abort', onAbort);
      }

      function finish(outcome: WorkspacePrDecisionCachedOutcome): void {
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
        finish(abortedDecisionOutcome(now));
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
    get(workspaceCwd, repo, prNumber, scopeKey) {
      const rootKey = resolveRootKey(workspaceCwd);
      const cached = readCachedState(
        makeKey(rootKey, repo, prNumber, scopeKey),
      );
      return cached?.state === 'fresh' ? cached.outcome : undefined;
    },

    getOrLoad(workspaceCwd, repo, prNumber, loader, getOptions) {
      const rootKey = resolveRootKey(workspaceCwd);
      const key = makeKey(rootKey, repo, prNumber, getOptions?.scopeKey);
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
        if (cached) {
          return Promise.resolve(
            cached.state === 'stale'
              ? { ...cached.outcome, stale: true }
              : cached.outcome,
          );
        }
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
          return Promise.resolve({ ...cached.outcome, stale: true });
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

export interface WorkspaceGitHubPrDecisionRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  fetchWorkspaceDecision?: typeof fetchWorkspaceGitHubPullRequestDecision;
  resolvePullRequestUrl?: typeof resolveWorkspacePullRequestUrl;
  fetchAutomationReports?: (
    decision: GitHubPullRequestDecision,
    runtime: WorkspaceRuntime,
    signal: AbortSignal,
    options?: { refresh?: boolean },
  ) => Promise<
    unknown[] | { reports: unknown[]; warnings?: string[] } | undefined
  >;
  cache?: WorkspacePrDecisionCache;
  cacheTtlMs?: number;
  cacheStaleTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
  /** Optional companion hook invoked when an explicit refresh=1 is requested. */
  onRefresh?: (cwd: string, prNumber: number) => void;
}

export function registerWorkspaceGitHubPrDecisionRoutes(
  app: Application,
  deps: WorkspaceGitHubPrDecisionRouteDeps,
): void {
  const cache =
    deps.cache ??
    createWorkspacePrDecisionCache({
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
  const fetchWorkspaceDecision =
    deps.fetchWorkspaceDecision ?? fetchWorkspaceGitHubPullRequestDecision;
  const resolvePullRequestUrl =
    deps.resolvePullRequestUrl ?? resolveWorkspacePullRequestUrl;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;

  // Automation reports must travel with the exact decision snapshot they were
  // fetched for. When a stale decision is served, attach only the reports
  // memoized for that snapshot instead of querying the (possibly newer) remote
  // head, which would mix two commits in one response.
  interface AutomationMemoEntry {
    reports?: unknown[];
    warnings?: string[];
    error?: string;
  }
  const automationMemo = new Map<string, AutomationMemoEntry>();
  const decisionLoadTokens = new WeakMap<
    FetchGitHubPullRequestDecisionResult,
    number
  >();
  let nextDecisionLoadToken = 0;
  const beginDecisionLoad = (
    target: FetchGitHubPullRequestDecisionResult,
  ): number => {
    const token = ++nextDecisionLoadToken;
    decisionLoadTokens.set(target, token);
    return token;
  };
  const resolveDecisionLoadToken = (
    target: FetchGitHubPullRequestDecisionResult,
  ): number => {
    const existing = decisionLoadTokens.get(target);
    return existing ?? beginDecisionLoad(target);
  };
  const rememberAutomation = (
    key: string,
    entry: AutomationMemoEntry,
  ): void => {
    if (automationMemo.has(key)) automationMemo.delete(key);
    automationMemo.set(key, entry);
    while (automationMemo.size > WORKSPACE_PR_DECISION_CACHE_MAX_ENTRIES) {
      const oldest = automationMemo.keys().next().value;
      if (oldest === undefined) break;
      automationMemo.delete(oldest);
    }
  };

  app.get(
    '/workspaces/:workspace/github/prs/:number/decision',
    async (req, res) => {
      const route = 'GET /workspaces/:workspace/github/prs/:number/decision';
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      if (res.writableEnded || res.destroyed) return;
      applyReadHeaders(res);

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

      const refresh =
        req.query['refresh'] === '1' || req.query['refresh'] === 'true';

      const rawRepo = req.query['repo'];
      let repoSlug: string | undefined;
      if (rawRepo !== undefined) {
        if (typeof rawRepo !== 'string' || rawRepo === '') {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'repo must be a non-empty [host/]owner/repo slug',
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

      if (repoSlug !== undefined) {
        const repoHost = ghRepoArgHost(repoSlug);
        if (repoHost !== undefined) {
          const hostAllowed = await isAllowedHost(
            repoHost,
            cwd,
            runtime.env.effectiveEnv,
          );
          try {
            runtime.generationGuard?.assertOpen();
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return;
            deps.sendBridgeError(res, err, { route });
            return;
          }
          if (!hostAllowed) {
            res.status(400).json({
              errorKind: 'parse_error',
              error: 'pull request host is not configured for this workspace',
              code: 'invalid_pr_reference',
              status: 400,
            });
            return;
          }
        }
      }

      const abortScope = createRequestAbortScope(res);
      try {
        if (refresh) {
          deps.onRefresh?.(runtime.workspaceCwd, prNumber);
          if (cwd !== runtime.workspaceCwd) {
            deps.onRefresh?.(cwd, prNumber);
          }
        }
        const env = runtime.env.effectiveEnv ?? {};
        const envFingerprint = envFingerprintForGh(env);
        const repoScope = await resolveWorkspacePrRepositoryScope(
          cwd,
          repo,
          runtime.env.effectiveEnv,
        );
        try {
          runtime.generationGuard?.assertOpen();
        } catch (err) {
          if (sendGenerationClosedError(res, err)) return;
          deps.sendBridgeError(res, err, { route });
          return;
        }
        const scopeKey = `${findGitRoot(cwd) ?? cwd}\u0000${envFingerprint}\u0000${repoScope ?? ''}`;
        const runtimeScope = runtimeScopeKey(runtime);
        const canCommit = (): boolean =>
          isRuntimeCommitAllowed(deps.workspaceRegistry, runtime);
        const checkRepositoryScope = async (
          decisionUrl: string,
          signal?: AbortSignal,
        ): Promise<RepositoryTargetCheck> => {
          if (repo !== undefined) return { kind: 'current' };
          if (repoScope?.startsWith('unresolved:') === true) {
            if (signal?.aborted || !canCommit()) {
              return { kind: 'changed' };
            }
            const resolved = await resolvePullRequestUrl(cwd, prNumber, {
              env,
              ...(signal ? { signal } : {}),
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
            return sameGitHubPrTarget(decisionUrl, resolved.url, prNumber)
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
            FetchGitHubPullRequestDecisionResult,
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
        const sendUnavailableRuntime = (): void => {
          sendWorkspaceRuntimeUnavailable(res);
        };
        const localRepositoryScopeStable = async (): Promise<boolean> => {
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
        const repositoryChangedResult: FetchGitHubPullRequestDecisionResult = {
          kind: 'error',
          reason: 'failed',
          message: REPOSITORY_CHANGED_MESSAGE,
        };
        const automationMemoKey = (
          target: GitHubPullRequestDecision,
          loadToken: number,
        ): string =>
          `${scopeKey}\u0000${runtime.workspaceCwd}\u0000${runtimeScope}\u0000${loadToken}\u0000${repo ?? ''}\u0000${prNumber}\u0000${target.url}\u0000${target.headSha ?? ''}`;
        const prepareAutomation = async (
          target: GitHubPullRequestDecision,
          loadToken: number,
          signal: AbortSignal,
          forceRefresh: boolean,
        ): Promise<AutomationMemoEntry> => {
          const memoKey = automationMemoKey(target, loadToken);
          const fetchReports = deps.fetchAutomationReports;
          if (!fetchReports) return {};
          if (signal.aborted || !canCommit()) return {};
          try {
            const reportResult = forceRefresh
              ? await fetchReports(target, runtime, signal, { refresh: true })
              : await fetchReports(target, runtime, signal);
            if (
              !automationReportsMatchDecisionHead(target.headSha, reportResult)
            ) {
              if (!signal.aborted && canCommit()) {
                rememberAutomation(memoKey, {});
              }
              return {};
            }
            const entry: AutomationMemoEntry = {};
            if (Array.isArray(reportResult)) {
              entry.reports = reportResult;
            } else if (reportResult) {
              entry.reports = reportResult.reports;
              if (reportResult.warnings && reportResult.warnings.length > 0) {
                entry.warnings = reportResult.warnings;
              }
            }
            if (!signal.aborted && canCommit()) {
              rememberAutomation(memoKey, entry);
            }
            return entry;
          } catch (err) {
            const entry: AutomationMemoEntry = {
              error: sanitizeGitHubPrErrorMessage(
                err instanceof Error ? err.message : String(err),
                runtime.workspaceCwd,
              ),
            };
            if (!signal.aborted && canCommit()) {
              rememberAutomation(memoKey, entry);
            }
            return entry;
          }
        };
        const outcome = await cache.getOrLoad(
          runtime.workspaceCwd,
          repo,
          prNumber,
          async (signal) => {
            const fetched = await fetchWorkspaceDecision(cwd, prNumber, {
              ...(repo !== undefined ? { repo } : {}),
              isResolvedHostAllowed: (host) =>
                isAllowedHost(host, cwd, runtime.env.effectiveEnv),
              env,
              signal,
            });
            if (fetched.kind !== 'ok') return fetched;
            if (!(await localRepositoryScopeStable())) {
              return repositoryChangedResult;
            }
            if (!deps.fetchAutomationReports) {
              return fetched;
            }
            const result: FetchGitHubPullRequestDecisionResult = {
              ...fetched,
            };
            const loadToken = beginDecisionLoad(result);
            await prepareAutomation(
              result.decision,
              loadToken,
              signal,
              refresh,
            );
            if (!(await localRepositoryScopeStable())) {
              return repositoryChangedResult;
            }
            return result;
          },
          { refresh, signal: abortScope.signal, scopeKey, canCommit, runtime },
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (!canCommit()) {
          sendUnavailableRuntime();
          return;
        }
        if (outcome.result.kind === 'error') {
          debugLogger.debug('GitHub PR decision failed', {
            workspaceCwd: runtime.workspaceCwd,
            prNumber,
            reason: outcome.result.reason,
            message: outcome.result.message,
          });
          if (outcome.result.message === REPOSITORY_CHANGED_MESSAGE) {
            sendRepositoryScopeChanged();
            return;
          }
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.result.reason,
              outcome.result.message,
              runtime.workspaceCwd,
              { binary: outcome.result.binary, isMutation: false },
            ),
          );
          return;
        }
        const decision = outcome.result.decision;
        let decisionHost: string | undefined;
        try {
          decisionHost = canonicalGhRepoHost(new URL(decision.url).host);
        } catch {
          decisionHost = undefined;
        }
        if (
          decisionHost === undefined ||
          !(await isAllowedHost(decisionHost, cwd, runtime.env.effectiveEnv))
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
        let automationReports: unknown[] | undefined;
        let automationReportWarnings: string[] | undefined;
        let automationReportsError: string | undefined;
        if (deps.fetchAutomationReports) {
          const loadToken = resolveDecisionLoadToken(outcome.result);
          const memoKey = automationMemoKey(decision, loadToken);
          let memo = automationMemo.get(memoKey);
          const servingStale = outcome.stale === true && !refresh;
          if (!memo && !servingStale) {
            memo = await prepareAutomation(
              decision,
              loadToken,
              abortScope.signal,
              refresh,
            );
          }
          if (memo) {
            automationReports = memo.reports;
            automationReportWarnings = memo.warnings;
            automationReportsError = memo.error;
          }
        }
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (!canCommit()) {
          sendUnavailableRuntime();
          return;
        }
        const scopeCheck = await checkRepositoryScope(
          decision.url,
          abortScope.signal,
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (!canCommit()) {
          sendUnavailableRuntime();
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
          decision,
          ...(automationReports !== undefined ? { automationReports } : {}),
          ...(automationReportWarnings !== undefined
            ? { automationReportWarnings }
            : {}),
          ...(automationReportsError !== undefined
            ? { automationReportsError }
            : {}),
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
