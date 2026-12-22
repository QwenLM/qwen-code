/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Application } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  fetchWorkspaceGitHubPullRequestDecision,
  type FetchGitHubPullRequestDecisionResult,
  type GitHubPullRequestDecision,
} from '@qwen-code/qwen-code-core/utils/github-pr-decision.js';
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
} from '../workspace-route-runtime.js';
import {
  createRequestAbortScope,
  mapActionFailureToHttp,
  parsePrNumberParam,
  sendActionError,
} from './session-pr-actions-route.js';
import { applyReadHeaders } from './workspace-file-read.js';
import { sanitizeGitHubPrErrorMessage } from './workspace-github-prs.js';

const debugLogger = createDebugLogger('GITHUB_PR_DECISION');

export const WORKSPACE_GITHUB_PR_DECISION_CAPABILITY =
  'workspace_github_pr_decision' as const;

export const WORKSPACE_PR_DECISION_CACHE_TTL_MS = 30_000;
export const WORKSPACE_PR_DECISION_CACHE_MAX_ENTRIES = 64;

export interface WorkspacePrDecisionCachedOutcome {
  result: FetchGitHubPullRequestDecisionResult;
  fetchedAt: number;
}

export interface WorkspacePrDecisionCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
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
    options?: { refresh?: boolean; signal?: AbortSignal; scopeKey?: string },
  ): Promise<WorkspacePrDecisionCachedOutcome>;
  invalidate(workspaceCwd: string, prNumber?: number): void;
}

interface CachedDecisionEntry {
  rootKey: string;
  number: number;
  outcome: WorkspacePrDecisionCachedOutcome;
  storedAt: number;
}

interface InflightDecisionEntry {
  rootKey: string;
  number: number;
  controller: AbortController;
  subscribers: number;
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
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? WORKSPACE_PR_DECISION_CACHE_MAX_ENTRIES),
  );
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, CachedDecisionEntry>();
  const inflight = new Map<string, InflightDecisionEntry>();

  const resolveRootKey = (workspaceCwd: string): string =>
    findGitRoot(workspaceCwd) ?? workspaceCwd;

  const makeKey = (
    rootKey: string,
    repo: string | undefined,
    prNumber: number,
    scopeKey?: string,
  ): string =>
    `${rootKey}\u0000${scopeKey ?? ''}\u0000${repo ?? ''}\u0000${prNumber}`;

  const readCached = (
    key: string,
  ): WorkspacePrDecisionCachedOutcome | undefined => {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (now() - entry.storedAt >= ttlMs) {
      cache.delete(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.outcome;
  };

  const storeCached = (
    key: string,
    rootKey: string,
    prNumber: number,
    outcome: WorkspacePrDecisionCachedOutcome,
  ): void => {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, {
      rootKey,
      number: prNumber,
      outcome,
      storedAt: outcome.fetchedAt,
    });
    while (cache.size > maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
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
      return readCached(makeKey(rootKey, repo, prNumber, scopeKey));
    },

    getOrLoad(workspaceCwd, repo, prNumber, loader, getOptions) {
      const rootKey = resolveRootKey(workspaceCwd);
      const key = makeKey(rootKey, repo, prNumber, getOptions?.scopeKey);
      const existing = inflight.get(key);
      if (existing) return subscribe(key, existing, getOptions?.signal);
      if (!getOptions?.refresh) {
        const cached = readCached(key);
        if (cached) return Promise.resolve(cached);
      }

      const controller = new AbortController();
      const entry: InflightDecisionEntry = {
        rootKey,
        number: prNumber,
        controller,
        subscribers: 0,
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
            if (result.kind === 'ok' && !controller.signal.aborted) {
              storeCached(key, rootKey, prNumber, { result, fetchedAt });
            }
          }
          return { result, fetchedAt };
        });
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
      ...(deps.cacheTtlMs !== undefined ? { ttlMs: deps.cacheTtlMs } : {}),
      ...(deps.maxCacheEntries !== undefined
        ? { maxEntries: deps.maxCacheEntries }
        : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
  const fetchWorkspaceDecision =
    deps.fetchWorkspaceDecision ?? fetchWorkspaceGitHubPullRequestDecision;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;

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
        const envFingerprint = createHash('sha256')
          .update(
            JSON.stringify([
              env['GH_HOST'] ?? '',
              env['GH_REPO'] ?? '',
              env['GH_TOKEN'] ?? '',
              env['GITHUB_TOKEN'] ?? '',
              env['GH_ENTERPRISE_TOKEN'] ?? '',
              env['GH_CONFIG_DIR'] ?? '',
              env['XDG_CONFIG_HOME'] ?? '',
              env['HOME'] ?? '',
              env['PATH'] ?? '',
            ]),
          )
          .digest('hex');
        const scopeKey = `${findGitRoot(cwd) ?? cwd}\u0000${envFingerprint}`;
        const outcome = await cache.getOrLoad(
          runtime.workspaceCwd,
          repo,
          prNumber,
          (signal) =>
            fetchWorkspaceDecision(cwd, prNumber, {
              ...(repo !== undefined ? { repo } : {}),
              env,
              signal,
            }),
          { refresh, signal: abortScope.signal, scopeKey },
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (outcome.result.kind === 'error') {
          debugLogger.debug('GitHub PR decision failed', {
            workspaceCwd: runtime.workspaceCwd,
            prNumber,
            reason: outcome.result.reason,
            message: outcome.result.message,
          });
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
          try {
            const reportResult = refresh
              ? await deps.fetchAutomationReports(
                  decision,
                  runtime,
                  abortScope.signal,
                  { refresh: true },
                )
              : await deps.fetchAutomationReports(
                  decision,
                  runtime,
                  abortScope.signal,
                );
            if (Array.isArray(reportResult)) {
              automationReports = reportResult;
            } else if (reportResult) {
              automationReports = reportResult.reports;
              if (reportResult.warnings && reportResult.warnings.length > 0) {
                automationReportWarnings = reportResult.warnings;
              }
            }
          } catch (err) {
            if (
              abortScope.signal.aborted ||
              res.writableEnded ||
              res.destroyed
            ) {
              return;
            }
            automationReportsError = sanitizeGitHubPrErrorMessage(
              err instanceof Error ? err.message : String(err),
              runtime.workspaceCwd,
            );
          }
        }
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        res.status(200).json({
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
