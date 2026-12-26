/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Application, RequestHandler } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isValidSessionPrUrl } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { parseGitHubPullRequestTarget } from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import {
  fetchWorkspaceGitHubPullRequestViewedFiles,
  mergeGitHubPullRequestViewedFiles,
  type FetchGitHubPullRequestViewedFilesResult,
} from '@qwen-code/qwen-code-core/utils/github-pr-viewed-files.js';
import {
  GITHUB_PR_ERROR_MESSAGE_MAX,
  GITHUB_PR_LIST_LIMIT,
  MAX_PR_LIST_LIMIT,
  createGitHubPullRequest,
  fetchGitHubPullRequestFiles,
  fetchGitHubPullRequests,
  fetchPullRequestByReference,
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  getDefaultBranch,
  ghRepoArgHost,
  isValidGitHubPrAuthor,
  isValidGitHubPrListState,
  isValidGitHubPrSearch,
  pullRequestViewUrl,
  readGitHubPullRequestTemplate,
  type FetchGitHubPullRequestFilesResult,
  type FetchGitHubPullRequestsOptions,
  type FetchGitHubPullRequestsResult,
  type GitHubPullRequestListState,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  fetchGitHubPullRequestDiscussionSummary,
  type FetchGitHubPullRequestDiscussionSummaryResult,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion-summary.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { safeBody } from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveSessionManagedGitCwdForRoute,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';
import {
  enrichPullRequestsWithPrWatchState,
  resolvePrWatchLookupDirs,
} from './workspace-github-prs-enrichment.js';
import type { PrWatchUiDirOptions } from '../server/pr-watch-store.js';

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_DISCUSSION_CACHE_TTL_MS = 30_000;
const MAX_DISCUSSION_CACHE_ENTRIES = 100;
const MAX_PR_LIST_CACHE_ENTRIES = 64;
const BARE_PR_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;
const HASH_PR_NUMBER_PATTERN = /^#([1-9]\d*)$/;
const PR_LIST_LIMIT_PATTERN = /^[1-9]\d{0,2}$/;
// Keep optional viewed-state enrichment well below the SDK's 30s default
// request timeout so base file lists still arrive on slow GitHub responses.
const VIEWED_FILES_ENRICHMENT_BUDGET_MS = 20_000;
const debugLogger = createDebugLogger('GITHUB_PRS');

function envFingerprintForGh(
  env: Readonly<Record<string, string | undefined>> | undefined,
): string {
  const effective = env ?? {};
  return createHash('sha256')
    .update(
      JSON.stringify([
        effective['GH_HOST'] ?? '',
        effective['GH_REPO'] ?? '',
        effective['GH_TOKEN'] ?? '',
        effective['GITHUB_TOKEN'] ?? '',
        effective['GH_ENTERPRISE_TOKEN'] ?? '',
        effective['GITHUB_ENTERPRISE_TOKEN'] ?? '',
        effective['GH_CONFIG_DIR'] ?? '',
        effective['XDG_CONFIG_HOME'] ?? '',
        effective['HOME'] ?? '',
        effective['PATH'] ?? '',
      ]),
    )
    .digest('hex')
    .slice(0, 16);
}

interface ParsedPrListQuery {
  state: GitHubPullRequestListState;
  author?: string;
  search?: string;
  limit: number;
}

function parsePrListQuery(
  query: Record<string, unknown>,
): { ok: true; value: ParsedPrListQuery } | { ok: false; error: string } {
  let state: GitHubPullRequestListState = 'open';
  if (query['state'] !== undefined) {
    const raw = query['state'];
    if (typeof raw !== 'string' || !isValidGitHubPrListState(raw)) {
      return {
        ok: false,
        error: 'state must be one of open, closed, merged, or all',
      };
    }
    state = raw;
  }

  let author: string | undefined;
  if (query['author'] !== undefined) {
    const raw = query['author'];
    if (typeof raw !== 'string' || !isValidGitHubPrAuthor(raw)) {
      return {
        ok: false,
        error: 'author must be @me or a valid GitHub login',
      };
    }
    author = raw;
  }

  let search: string | undefined;
  if (query['search'] !== undefined) {
    const raw = query['search'];
    if (typeof raw !== 'string' || !isValidGitHubPrSearch(raw)) {
      return {
        ok: false,
        error:
          'search must be a non-empty string up to 256 characters without control characters or a leading "-"',
      };
    }
    search = raw.trim();
  }

  let limit = GITHUB_PR_LIST_LIMIT;
  if (query['limit'] !== undefined) {
    const raw = query['limit'];
    if (typeof raw !== 'string' || !PR_LIST_LIMIT_PATTERN.test(raw)) {
      return {
        ok: false,
        error: `limit must be an integer between 1 and ${MAX_PR_LIST_LIMIT}`,
      };
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_PR_LIST_LIMIT) {
      return {
        ok: false,
        error: `limit must be an integer between 1 and ${MAX_PR_LIST_LIMIT}`,
      };
    }
    limit = parsed;
  }

  return {
    ok: true,
    value: {
      state,
      ...(author !== undefined ? { author } : {}),
      ...(search !== undefined ? { search } : {}),
      limit,
    },
  };
}

type ParsedResolvePrReference =
  | { kind: 'number'; value: string }
  | { kind: 'url'; value: string; host: string };

function parseResolvePrReference(
  rawRef: unknown,
): ParsedResolvePrReference | undefined {
  if (typeof rawRef !== 'string') return undefined;
  const trimmed = rawRef.trim();
  if (!trimmed) return undefined;
  if (BARE_PR_NUMBER_PATTERN.test(trimmed)) {
    return { kind: 'number', value: trimmed };
  }
  const hashMatch = HASH_PR_NUMBER_PATTERN.exec(trimmed);
  if (hashMatch?.[1]) {
    const number = Number(hashMatch[1]);
    return Number.isSafeInteger(number) && number > 0
      ? { kind: 'number', value: String(number) }
      : undefined;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const canonical = pullRequestViewUrl(trimmed);
    if (!canonical || !isValidSessionPrUrl(canonical)) return undefined;
    try {
      const host = canonicalGhRepoHost(new URL(canonical).host);
      return host ? { kind: 'url', value: canonical, host } : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function sanitizeMessage(message: string, workspaceCwd: string): string {
  return message.split(workspaceCwd).join('<workspace>');
}

// The resolved fallback binary can contain spaces (`/Users/John Smith/...`),
// which a whitespace-bounded token sweep cannot own; redacting the exact value
// the producer reported removes it whole.
function redactKnownValue(message: string, value: string | undefined): string {
  return value === undefined || value === ''
    ? message
    : message.split(value).join('<path>');
}

// The resolved gh binary can be an absolute install path (a launchd-shaped
// daemon's PATH does not carry the package-manager bin dir), and Node's spawn
// errors embed it — as can gh's own stderr. Sweep ANY surviving absolute-path
// token, whatever sentence wraps it, AFTER the two known-path replacements so
// they still label their payloads, and BEFORE the caller truncates: the
// display cap must never cut a path before it is redacted.
//
// The negative lookbehind is what keeps the sweep honest about token starts:
// a path glued after `=`, `,`, `[` or a backtick is still a path (`open=/Users/…`
// from gh's own stderr, `` `/Users/…` `` from Node), while `:` and `/` stay
// excluded so `https://…` and a mid-path slash are never re-matched, and `>`
// stays excluded so the `<workspace>/sub` label survives.
function sweepAbsolutePaths(message: string): string {
  return message.replace(
    /(?<![\w~.:/\\<>-])(?:\/|[A-Za-z]:[\\/]|\\\\)[^\s'"<>]*/g,
    '<path>',
  );
}

/**
 * Redact resolved fallback binary, workspace, optional git root, and any
 * remaining absolute-path tokens from a GitHub CLI failure message before
 * truncating to the wire cap.
 */
export function sanitizeGitHubPrErrorMessage(
  rawMessage: string,
  workspaceCwd: string,
  binary?: string,
  gitRoot?: string,
): string {
  let sanitized = sanitizeMessage(
    redactKnownValue(rawMessage, binary),
    workspaceCwd,
  );
  if (gitRoot) {
    sanitized = sanitizeMessage(sanitized, gitRoot);
  }
  return sweepAbsolutePaths(sanitized).slice(0, GITHUB_PR_ERROR_MESSAGE_MAX);
}

export function registerWorkspaceQualifiedGitHubPrsRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    /** Coalescing/refresh window for the cached PR list. Defaults to 60s. */
    cacheTtlMs?: number;
    /** Coalescing/refresh window for the cached PR discussion. Defaults to 30s. */
    discussionCacheTtlMs?: number;
    /** Maximum cached `(workspace, query)` entries before oldest-entry eviction. */
    maxCacheEntries?: number;
    /** Optional companion hook invoked whenever PR caches are invalidated. */
    onInvalidatePrsCache?: (cwd: string, prNumber?: number) => void;
    /** Optional override for the PR watch state directory used to enrich open PR rows. */
    prWatchDir?: string;
    /** Observation-only UI watch dir options (managed-local scopes use baseDir + scopeKey). */
    prWatchUiDirOptions?: PrWatchUiDirOptions;
    /** Optional override for viewed-file GraphQL enrichment in tests. */
    fetchViewedFiles?: typeof fetchWorkspaceGitHubPullRequestViewedFiles;
    /** Optional override for the total viewed-state enrichment deadline in tests. */
    viewedFilesEnrichmentBudgetMs?: number;
    /** Optional override for PR selector host allowlist checks in tests. */
    isAllowedHost?: typeof isAllowedPrSelectorHost;
    /** Callback invoked when viewed-file enrichment resolves a verified PR node ID. */
    onViewedFilesResolved?: (entry: {
      rootKey: string;
      envFingerprint: string;
      repo: string | undefined;
      prNumber: number;
      url: string;
      host: string;
      prNodeId: string;
    }) => void;
  },
): {
  invalidatePrsCache: (cwd: string, prNumber?: number) => void;
  invalidatePrFiles: (cwd: string, prNumber?: number) => void;
} {
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const discussionTtlMs =
    deps.discussionCacheTtlMs ?? DEFAULT_DISCUSSION_CACHE_TTL_MS;
  const maxCacheEntries = Math.max(
    1,
    deps.maxCacheEntries ?? MAX_PR_LIST_CACHE_ENTRIES,
  );
  const fetchViewedFiles =
    deps.fetchViewedFiles ?? fetchWorkspaceGitHubPullRequestViewedFiles;
  const viewedEnrichmentBudgetMs = Math.max(
    0,
    deps.viewedFilesEnrichmentBudgetMs ?? VIEWED_FILES_ENRICHMENT_BUDGET_MS,
  );
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;

  // Closure-scoped, git-root-normalized, per-query PR cache (one daemon per
  // process). `gh pr list` with CI rollup is the slow part (multi-second
  // GitHub round-trips); normalizing the workspace key via `findGitRoot` lets
  // checkouts and subdirectories of the same repository share one warm
  // snapshot per query variant and save gh quota. A pending load is reused
  // regardless of age or `?refresh=1`, so concurrent opens or refreshes
  // coalesce onto one `gh` spawn. Only `ok` results are cached — failures,
  // `not_a_repo`, and aborted loads clear the entry immediately. Bounded to
  // `maxCacheEntries` so distinct search queries cannot grow memory without
  // bound.
  interface CachedPrsOutcome {
    result: FetchGitHubPullRequestsResult;
    fetchedAt: number;
  }
  interface PrsCacheEntry {
    promise: Promise<CachedPrsOutcome>;
    settled: boolean;
    settledAt: number | null;
    abortController: AbortController;
    activeSubscribers: number;
  }
  const cache = new Map<string, PrsCacheEntry>();

  const resolvePrCacheKey = (cwd: string): string => findGitRoot(cwd) ?? cwd;

  const resolvePrCacheEntryKey = (
    workspaceCwd: string,
    query: ParsedPrListQuery,
  ): string =>
    `${resolvePrCacheKey(workspaceCwd)}\u0000${query.state}\u0000${query.author ?? ''}\u0000${query.search ?? ''}\u0000${query.limit}`;

  interface PrFilesInFlightEntry {
    rootKey: string;
    workspaceCwd: string;
    number: number;
    promise: Promise<FetchGitHubPullRequestFilesResult>;
  }
  const prFilesInFlight = new Map<string, PrFilesInFlightEntry>();

  const invalidatePrFiles = (cwd: string, prNumber?: number): void => {
    const rootKey = resolvePrCacheKey(cwd);
    for (const [key, entry] of Array.from(prFilesInFlight.entries())) {
      if (
        (entry.rootKey === rootKey || entry.workspaceCwd === cwd) &&
        (prNumber === undefined || entry.number === prNumber)
      ) {
        prFilesInFlight.delete(key);
      }
    }
    deps.onInvalidatePrsCache?.(cwd, prNumber);
  };

  const invalidatePrsCache = (cwd: string, prNumber?: number): void => {
    const rootKey = resolvePrCacheKey(cwd);
    const prefix = `${rootKey}\u0000`;
    for (const key of Array.from(cache.keys())) {
      if (key === rootKey || key.startsWith(prefix)) {
        cache.delete(key);
      }
    }
    invalidatePrFiles(cwd, prNumber);
  };

  const evictIfFull = (now: number): void => {
    if (cache.size < maxCacheEntries) return;
    for (const [key, value] of cache) {
      if (value.settledAt !== null && now - value.settledAt >= ttlMs) {
        cache.delete(key);
        if (cache.size < maxCacheEntries) return;
      }
    }
    for (const [key, value] of cache) {
      if (value.settledAt !== null) {
        cache.delete(key);
        if (cache.size < maxCacheEntries) return;
      }
    }
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  };

  const acquirePullRequestsEntry = (
    workspaceCwd: string,
    query: ParsedPrListQuery,
    env: Readonly<Record<string, string | undefined>> | undefined,
    refresh: boolean,
  ): { cacheKey: string; entry: PrsCacheEntry } => {
    const cacheKey = resolvePrCacheEntryKey(workspaceCwd, query);
    const now = Date.now();
    const existing = cache.get(cacheKey);
    const reusable =
      existing !== undefined &&
      (!existing.settled ||
        (!refresh &&
          existing.settledAt !== null &&
          now - existing.settledAt < ttlMs));
    if (reusable) {
      return { cacheKey, entry: existing };
    }

    if (existing !== undefined) cache.delete(cacheKey);
    evictIfFull(now);
    const abortController = new AbortController();
    const fetchOptions: FetchGitHubPullRequestsOptions = {
      state: query.state,
      limit: query.limit,
      ...(query.author !== undefined ? { author: query.author } : {}),
      ...(query.search !== undefined ? { search: query.search } : {}),
      signal: abortController.signal,
    };
    const entry: PrsCacheEntry = {
      promise: Promise.resolve({
        result: { kind: 'not_a_repo' },
        fetchedAt: 0,
      }),
      settled: false,
      settledAt: null,
      abortController,
      activeSubscribers: 0,
    };
    entry.promise = fetchGitHubPullRequests(
      workspaceCwd,
      env,
      fetchOptions,
    ).then(
      (result) => {
        const fetchedAt = Date.now();
        entry.settled = true;
        if (cache.get(cacheKey) === entry) {
          if (result.kind === 'ok') entry.settledAt = fetchedAt;
          else cache.delete(cacheKey);
        }
        return { result, fetchedAt };
      },
      (err) => {
        entry.settled = true;
        if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
        throw err;
      },
    );
    cache.set(cacheKey, entry);
    return { cacheKey, entry };
  };

  // In-flight coalescing for the files route: concurrent requests for the same
  // cwd+number+repo share one `gh` spawn, mirroring the PR-list cache's
  // pending-load reuse. Entries clear once settled or invalidated by a PR
  // mutation so a later open re-reads fresh data rather than a stale snapshot.
  const getPrFiles = (
    workspaceCwd: string,
    cwd: string,
    number: number,
    env?: Readonly<Record<string, string | undefined>>,
    repo?: string,
  ): Promise<FetchGitHubPullRequestFilesResult> => {
    const envFp = envFingerprintForGh(env);
    const key = `${cwd}\u0000${envFp}\u0000${number}\u0000${repo ?? ''}`;
    const existing = prFilesInFlight.get(key);
    if (existing) return existing.promise;
    // Key the node-id cache by the git root actually read: a `?cwd=` nested
    // repository must not overwrite the workspace-root entry used by writes.
    const readRootKey = resolvePrCacheKey(cwd);
    const promise: Promise<FetchGitHubPullRequestFilesResult> = (async () => {
      const startedAt = Date.now();
      const base = await fetchGitHubPullRequestFiles(cwd, number, env, repo);
      if (base.kind !== 'ok') return base;
      const { prUrl: rawPrUrl, ...publicFiles } = base.files;
      if (publicFiles.viewedStateStatus !== undefined) {
        return { kind: 'ok', files: publicFiles };
      }
      const remainingMs = viewedEnrichmentBudgetMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        debugLogger.debug('PR viewed-files lookup skipped: deadline exceeded', {
          prNumber: number,
        });
        return {
          kind: 'ok',
          files: { ...publicFiles, viewedStateStatus: 'unavailable' },
        };
      }
      const controller = new AbortController();
      let resolveTimeout!: (
        result: FetchGitHubPullRequestViewedFilesResult,
      ) => void;
      const timeoutPromise =
        new Promise<FetchGitHubPullRequestViewedFilesResult>((resolve) => {
          resolveTimeout = resolve;
        });
      const timer = setTimeout(() => {
        controller.abort();
        resolveTimeout({
          kind: 'error',
          reason: 'failed',
          message: 'The viewed-state lookup exceeded its deadline.',
        });
      }, remainingMs);
      timer.unref?.();
      try {
        const viewedPromise = Promise.resolve().then(() =>
          fetchViewedFiles(cwd, number, {
            ...(repo !== undefined ? { repo } : {}),
            ...(rawPrUrl !== undefined ? { prUrl: rawPrUrl } : {}),
            ...(env !== undefined ? { env } : {}),
            signal: controller.signal,
            isResolvedHostAllowed: (host) => isAllowedHost(host, cwd, env),
          }),
        );
        void viewedPromise.catch(() => undefined);
        const viewed = await Promise.race([viewedPromise, timeoutPromise]);
        if (viewed.kind === 'ok') {
          const merged = mergeGitHubPullRequestViewedFiles(
            publicFiles,
            viewed.snapshot,
          );
          const target = parseGitHubPullRequestTarget(viewed.snapshot.url);
          if (target) {
            deps.onViewedFilesResolved?.({
              rootKey: readRootKey,
              envFingerprint: envFp,
              repo,
              prNumber: number,
              url: viewed.snapshot.url,
              host: target.host,
              prNodeId: viewed.snapshot.prNodeId,
            });
          }
          return { kind: 'ok', files: merged };
        }
        debugLogger.debug('PR viewed-files lookup unavailable', {
          prNumber: number,
          reason: viewed.reason,
        });
      } catch (err) {
        debugLogger.debug('PR viewed-files lookup threw', {
          prNumber: number,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        clearTimeout(timer);
      }
      return {
        kind: 'ok',
        files: {
          ...publicFiles,
          viewedStateStatus: 'unavailable',
        },
      };
    })();
    const entry: PrFilesInFlightEntry = {
      rootKey: resolvePrCacheKey(cwd),
      workspaceCwd,
      number,
      promise,
    };
    prFilesInFlight.set(key, entry);
    const settle = () => {
      if (prFilesInFlight.get(key) === entry) prFilesInFlight.delete(key);
    };
    promise.then(settle, settle);
    return promise;
  };

  app.get('/workspaces/:workspace/github/prs', async (req, res) => {
    const route = 'GET /workspaces/:workspace/github/prs';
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

    const refresh =
      req.query['refresh'] === '1' || req.query['refresh'] === 'true';

    const parsedQuery = parsePrListQuery(req.query as Record<string, unknown>);
    if (!parsedQuery.ok) {
      res.status(400).json({
        errorKind: 'parse_error',
        error: parsedQuery.error,
        code: 'invalid_pr_list_query',
        status: 400,
      });
      return;
    }

    applyReadHeaders(res);
    let releaseSubscriber: ((disconnected: boolean) => void) | undefined;
    try {
      const { cacheKey, entry } = acquirePullRequestsEntry(
        runtime.workspaceCwd,
        parsedQuery.value,
        runtime.env.effectiveEnv,
        refresh,
      );

      const subscribed = !entry.settled;
      let released = false;
      const onClose = (): void => {
        if (!res.writableEnded) {
          releaseSubscriber?.(true);
        }
      };
      releaseSubscriber = (disconnected: boolean): void => {
        if (!subscribed || released) return;
        released = true;
        res.off('close', onClose);
        entry.activeSubscribers = Math.max(0, entry.activeSubscribers - 1);
        if (disconnected && !entry.settled && entry.activeSubscribers === 0) {
          if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
          entry.abortController.abort();
        }
      };
      if (subscribed) {
        entry.activeSubscribers += 1;
        res.on('close', onClose);
      }

      const { result, fetchedAt } = await entry.promise;
      runtime.generationGuard?.assertOpen();
      if (res.writableEnded || res.destroyed) return;
      switch (result.kind) {
        case 'ok': {
          const primaryCwd =
            deps.workspaceRegistry.listEntries?.().find((e) => e.primary)
              ?.workspaceCwd ?? runtime.workspaceCwd;
          const watchDirs = resolvePrWatchLookupDirs({
            explicitDir: deps.prWatchDir,
            sessionRuntimeBaseDir: runtime.sessionRuntimeBaseDir,
            primaryWorkspaceCwd: primaryCwd,
            uiWatchDirOptions: deps.prWatchUiDirOptions,
          });
          const pullRequests = await enrichPullRequestsWithPrWatchState(
            result.pullRequests,
            watchDirs,
          );
          runtime.generationGuard?.assertOpen();
          if (res.writableEnded || res.destroyed) return;
          res.status(200).json({
            v: 1,
            workspaceCwd: runtime.workspaceCwd,
            available: true,
            pullRequests,
            fetchedAt,
            truncated: result.pullRequests.length >= parsedQuery.value.limit,
            limit: parsedQuery.value.limit,
          });
          return;
        }
        case 'not_a_repo':
          res.status(200).json({
            v: 1,
            workspaceCwd: runtime.workspaceCwd,
            available: false,
            pullRequests: [],
          });
          return;
        case 'cli_unavailable':
          res.status(502).json({
            code: 'github_cli_unavailable',
            status: 502,
          });
          return;
        case 'failed': {
          if (result.reason === 'invalid_query') {
            res.status(400).json({
              errorKind: 'parse_error',
              error: result.message,
              code: 'invalid_pr_list_query',
              status: 400,
            });
            return;
          }
          // Raw text stays server-side: the wire body is redacted, and the
          // sweep deletes exactly the token an operator needs to tell which
          // binary or config file failed.
          debugLogger.debug('GitHub PR list failed', {
            workspaceCwd: runtime.workspaceCwd,
            gitRoot: result.gitRoot,
            message: result.message,
          });
          // Sanitize workspace paths before truncating so a path straddling
          // the display boundary is redacted rather than cut mid-token.
          const error = sanitizeGitHubPrErrorMessage(
            result.message,
            runtime.workspaceCwd,
            result.binary,
            result.gitRoot,
          );
          res.status(502).json({
            error,
            code: 'github_prs_failed',
            status: 502,
          });
          return;
        }
        default:
          throw new Error(
            `unexpected fetchGitHubPullRequests result: ${JSON.stringify(result)}`,
          );
      }
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      if (res.writableEnded || res.destroyed) return;
      deps.sendBridgeError(res, err, { route });
    } finally {
      releaseSubscriber?.(false);
    }
  });

  app.get('/workspaces/:workspace/github/prs/resolve', async (req, res) => {
    const route = 'GET /workspaces/:workspace/github/prs/resolve';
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

    const validatedRef = parseResolvePrReference(req.query['ref']);
    if (!validatedRef) {
      res.status(400).json({
        errorKind: 'parse_error',
        error: 'ref must be a positive PR number or http(s) pull request URL',
        code: 'invalid_pr_reference',
        status: 400,
      });
      return;
    }

    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (cwd === undefined) return;

    if (validatedRef.kind === 'url') {
      const hostAllowed = await isAllowedPrSelectorHost(
        validatedRef.host,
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

    applyReadHeaders(res);
    try {
      const resolved = await fetchPullRequestByReference(
        cwd,
        validatedRef.value,
        runtime.env.effectiveEnv,
      );
      runtime.generationGuard?.assertOpen();
      if (
        resolved.status === 'pr' &&
        Number.isSafeInteger(resolved.number) &&
        resolved.number > 0 &&
        isValidSessionPrUrl(resolved.url)
      ) {
        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          status: 'pr',
          number: resolved.number,
          url: resolved.url,
          state: resolved.state,
        });
        return;
      }
      res.status(200).json({
        v: 1,
        workspaceCwd: runtime.workspaceCwd,
        status: 'error',
        reason: resolved.status === 'error' ? resolved.reason : 'failed',
      });
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      deps.sendBridgeError(res, err, { route });
    }
  });

  app.get(
    '/workspaces/:workspace/github/prs/:number/files',
    async (req, res) => {
      const route = 'GET /workspaces/:workspace/github/prs/:number/files';
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;

      const number = Number(req.params['number']);
      if (!Number.isInteger(number) || number <= 0) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'PR number must be a positive integer',
          status: 400,
        });
        return;
      }

      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (cwd === undefined) return;

      // Optional [host/]owner/repo of the bound PR when it lives in a different
      // repository (or on an Enterprise host) than the session checkout.
      // Distinguish absent (resolve the number in the session's repo) from
      // supplied-but-unusable: a repeated key parses to an array and an empty
      // value is not a slug, so reject both rather than silently dropping them
      // and answering with a same-numbered local PR. The core helper validates
      // the slug before `gh --repo`.
      const rawRepo = req.query['repo'];
      let repo: string | undefined;
      if (rawRepo !== undefined) {
        if (typeof rawRepo !== 'string' || rawRepo === '') {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'repo must be a non-empty [host/]owner/repo slug',
            status: 400,
          });
          return;
        }
        repo = rawRepo;
      }

      // A host-qualified slug names the endpoint gh presents its credential to,
      // so it passes the same trust gate as the resolve route BEFORE any spawn.
      // A hostless owner/repo resolves against github.com or GH_HOST and needs
      // none; a malformed slug is left to the core helper's argv gate so it
      // keeps its own invalid_repo answer.
      const repoHost = repo === undefined ? undefined : ghRepoArgHost(repo);
      if (repoHost !== undefined) {
        // ghRepoArgHost already returns the URL-normalised spelling the gate's
        // allowed set uses, so an explicit default port compares equal.
        const hostAllowed = await isAllowedPrSelectorHost(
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

      applyReadHeaders(res);
      try {
        const result = await getPrFiles(
          runtime.workspaceCwd,
          cwd,
          number,
          runtime.env.effectiveEnv,
          // gh builds its API base from the selector's host verbatim, so an
          // explicit default port would reach `https://host:443/api/graphql`
          // and answer 422. Hostless and malformed slugs pass through.
          // Uses the same endpoint spelling (`canonicalGhRepoHost`) the trust
          // gate above checked so gate and spawn cannot diverge.
          repo === undefined ? undefined : (canonicalGhRepoArg(repo) ?? repo),
        );
        try {
          runtime.generationGuard?.assertOpen();
        } catch (err) {
          if (sendGenerationClosedError(res, err)) return;
          deps.sendBridgeError(res, err, { route });
          return;
        }
        switch (result.kind) {
          case 'ok':
            res.status(200).json({
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              available: true,
              ...result.files,
            });
            return;
          case 'not_a_repo':
            res.status(200).json({
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              available: false,
              files: [],
              hiddenCount: 0,
              additions: 0,
              deletions: 0,
              headSha: '',
            });
            return;
          case 'cli_unavailable':
            res.status(502).json({
              error:
                'The GitHub CLI (gh) is not installed on the daemon host; install it and run `gh auth login`.',
              code: 'github_cli_unavailable',
              status: 502,
            });
            return;
          case 'failed': {
            // A malformed slug is a caller error, not a gh failure: the core
            // helper refuses it before any process starts. Classify by the
            // machine-readable reason, not the prose — a reword of the message
            // must not silently turn this into a retryable 502.
            if (result.reason === 'invalid_repo') {
              res.status(400).json({
                errorKind: 'parse_error',
                error: 'repo must be a valid [host/]owner/repo slug',
                status: 400,
              });
              return;
            }
            debugLogger.debug('GitHub PR files failed', {
              workspaceCwd: runtime.workspaceCwd,
              gitRoot: result.gitRoot,
              message: result.message,
            });
            const error = sanitizeGitHubPrErrorMessage(
              result.message,
              runtime.workspaceCwd,
              result.binary,
              result.gitRoot,
            );
            res.status(502).json({
              error,
              code: 'github_pr_files_failed',
              status: 502,
            });
            return;
          }
          default:
            throw new Error(
              `unexpected fetchGitHubPullRequestFiles result: ${JSON.stringify(result)}`,
            );
        }
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  interface DiscussionCacheEntry {
    expiresAt: number;
    result: Extract<
      FetchGitHubPullRequestDiscussionSummaryResult,
      { kind: 'ok' }
    >;
    seq: number;
  }
  const discussionCache = new Map<string, DiscussionCacheEntry>();
  const latestDiscussionKeySeq = new Map<string, number>();
  const inFlightDiscussion = new Map<
    string,
    {
      seq: number;
      promise: Promise<FetchGitHubPullRequestDiscussionSummaryResult>;
    }
  >();
  let discussionSeq = 0;

  const getPrDiscussion = (
    workspaceId: string,
    cwd: string,
    number: number,
    env: Readonly<Record<string, string | undefined>> | undefined,
    repo: string | undefined,
    forceRefresh: boolean,
  ): Promise<FetchGitHubPullRequestDiscussionSummaryResult> => {
    const key = `${workspaceId}\0${cwd}\0${number}\0${repo ?? ''}`;
    const now = Date.now();
    if (!forceRefresh) {
      const cached = discussionCache.get(key);
      if (cached) {
        if (now < cached.expiresAt) {
          return Promise.resolve(cached.result);
        }
        discussionCache.delete(key);
      }
      const existing = inFlightDiscussion.get(key);
      if (existing) {
        return existing.promise;
      }
    }

    const seq = ++discussionSeq;
    latestDiscussionKeySeq.delete(key);
    latestDiscussionKeySeq.set(key, seq);
    while (latestDiscussionKeySeq.size > MAX_DISCUSSION_CACHE_ENTRIES * 2) {
      const oldestSeqKey = latestDiscussionKeySeq.keys().next().value;
      if (oldestSeqKey === undefined) break;
      latestDiscussionKeySeq.delete(oldestSeqKey);
    }
    const promise = fetchGitHubPullRequestDiscussionSummary(
      cwd,
      number,
      env,
      repo,
    );
    const entry = { seq, promise };
    inFlightDiscussion.set(key, entry);
    promise.then(
      (result) => {
        if (inFlightDiscussion.get(key) === entry) {
          inFlightDiscussion.delete(key);
        }
        const newestSeq = latestDiscussionKeySeq.get(key) ?? 0;
        if (seq < newestSeq) {
          return;
        }
        if (result.kind === 'ok') {
          const prev = discussionCache.get(key);
          if (!prev || prev.seq < seq) {
            discussionCache.delete(key);
            discussionCache.set(key, {
              expiresAt: Date.now() + discussionTtlMs,
              result,
              seq,
            });
            while (discussionCache.size > MAX_DISCUSSION_CACHE_ENTRIES) {
              const oldestKey = discussionCache.keys().next().value;
              if (oldestKey === undefined) break;
              discussionCache.delete(oldestKey);
            }
          }
        } else {
          const prev = discussionCache.get(key);
          if (prev && prev.seq < seq) {
            discussionCache.delete(key);
          }
        }
      },
      () => {
        if (inFlightDiscussion.get(key) === entry) {
          inFlightDiscussion.delete(key);
        }
        const newestSeq = latestDiscussionKeySeq.get(key) ?? 0;
        if (seq < newestSeq) {
          return;
        }
        const prev = discussionCache.get(key);
        if (prev && prev.seq < seq) {
          discussionCache.delete(key);
        }
      },
    );
    return promise;
  };

  app.get(
    '/workspaces/:workspace/github/prs/:number/discussion-summary',
    async (req, res) => {
      applyReadHeaders(res);
      const route =
        'GET /workspaces/:workspace/github/prs/:number/discussion-summary';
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

      const rawNumber = req.params['number'];
      if (
        typeof rawNumber !== 'string' ||
        !BARE_PR_NUMBER_PATTERN.test(rawNumber)
      ) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'PR number must be a positive integer',
          status: 400,
        });
        return;
      }
      const number = Number(rawNumber);

      const rawRefresh = req.query['refresh'];
      let forceRefresh = false;
      if (rawRefresh !== undefined) {
        if (typeof rawRefresh !== 'string') {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'refresh must be "1", "true", "0", or "false"',
            status: 400,
          });
          return;
        }
        if (rawRefresh === '1' || rawRefresh === 'true') {
          forceRefresh = true;
        } else if (
          rawRefresh !== '' &&
          rawRefresh !== '0' &&
          rawRefresh !== 'false'
        ) {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'refresh must be "1", "true", "0", or "false"',
            status: 400,
          });
          return;
        }
      }

      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (cwd === undefined) return;

      const rawRepo = req.query['repo'];
      let repo: string | undefined;
      if (rawRepo !== undefined) {
        if (typeof rawRepo !== 'string' || rawRepo === '') {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'repo must be a non-empty [host/]owner/repo slug',
            status: 400,
          });
          return;
        }
        repo = rawRepo;
      }

      const repoHost = repo === undefined ? undefined : ghRepoArgHost(repo);
      if (repoHost !== undefined) {
        const hostAllowed = await isAllowedPrSelectorHost(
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

      try {
        const result = await getPrDiscussion(
          runtime.workspaceId,
          cwd,
          number,
          runtime.env.effectiveEnv,
          repo === undefined ? undefined : (canonicalGhRepoArg(repo) ?? repo),
          forceRefresh,
        );
        runtime.generationGuard?.assertOpen();
        switch (result.kind) {
          case 'ok':
            res.status(200).json({
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              available: true,
              discussion: result.discussion,
            });
            return;
          case 'not_a_repo':
            res.status(200).json({
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              available: false,
            });
            return;
          case 'not_found':
            res.status(404).json({
              error: 'Pull request not found',
              code: 'github_pr_not_found',
              status: 404,
            });
            return;
          case 'cli_unavailable':
            res.status(502).json({
              error:
                'The GitHub CLI (gh) is not installed on the daemon host; install it and run `gh auth login`.',
              code: 'github_cli_unavailable',
              status: 502,
            });
            return;
          case 'failed': {
            if (result.reason === 'invalid_repo') {
              res.status(400).json({
                errorKind: 'parse_error',
                error: 'repo must be a valid [host/]owner/repo slug',
                status: 400,
              });
              return;
            }
            debugLogger.debug('GitHub PR discussion failed', {
              workspaceCwd: runtime.workspaceCwd,
              gitRoot: result.gitRoot,
              message: result.message,
            });
            const error = sweepAbsolutePaths(
              sanitizeMessage(
                sanitizeMessage(
                  redactKnownValue(result.message, result.binary),
                  runtime.workspaceCwd,
                ),
                result.gitRoot,
              ),
            ).slice(0, GITHUB_PR_ERROR_MESSAGE_MAX);
            res.status(502).json({
              error,
              code: 'github_pr_discussion_failed',
              status: 502,
            });
            return;
          }
          default:
            throw new Error(
              `unexpected fetchGitHubPullRequestDiscussionSummary result: ${JSON.stringify(result)}`,
            );
        }
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/create',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/create';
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

      const body = safeBody(req);
      const title = body['title'];
      if (typeof title !== 'string' || !title.trim()) {
        res.status(400).json({ error: 'title is required' });
        return;
      }
      for (const field of ['body', 'base', 'head'] as const) {
        if (body[field] !== undefined && typeof body[field] !== 'string') {
          res.status(400).json({ error: `${field} must be a string` });
          return;
        }
      }
      if (body['draft'] !== undefined && typeof body['draft'] !== 'boolean') {
        res.status(400).json({ error: 'draft must be a boolean' });
        return;
      }
      const prBody =
        typeof body['body'] === 'string' ? body['body'] : undefined;
      const base = typeof body['base'] === 'string' ? body['base'] : undefined;
      const head = typeof body['head'] === 'string' ? body['head'] : undefined;
      const draft =
        typeof body['draft'] === 'boolean' ? body['draft'] : undefined;

      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (cwd === undefined) return;

      try {
        const result = await createGitHubPullRequest(
          cwd,
          {
            title: title.trim(),
            body: prBody,
            base,
            head,
            ...(draft !== undefined ? { draft } : {}),
          },
          runtime.env.effectiveEnv,
        );
        switch (result.kind) {
          case 'ok':
            invalidatePrsCache(runtime.workspaceCwd);
            if (cwd !== runtime.workspaceCwd) {
              invalidatePrsCache(cwd);
            }
            res.status(201).json({ url: result.url, number: result.number });
            return;
          case 'not_a_repo':
            res.status(404).json({ error: 'not_a_git_repository' });
            return;
          case 'cli_unavailable':
            res.status(502).json({
              error: 'gh CLI not available',
              code: 'github_cli_unavailable',
            });
            return;
          case 'failed':
            // Raw text stays server-side; the wire body is redacted.
            debugLogger.debug('GitHub PR create failed', {
              workspaceCwd: runtime.workspaceCwd,
              gitRoot: result.gitRoot,
              message: result.message,
            });
            // Sanitize both the workspace cwd and the git root (gh runs at the
            // git root, which may be a parent of the workspace) before truncating.
            res.status(502).json({
              error: sanitizeGitHubPrErrorMessage(
                result.message,
                runtime.workspaceCwd,
                result.binary,
                result.gitRoot,
              ),
              code: 'github_pr_create_failed',
            });
            return;
          default:
            res.status(500).json({ error: 'unexpected result' });
            return;
        }
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.get('/workspaces/:workspace/github/pr-template', async (req, res) => {
    const route = 'GET /workspaces/:workspace/github/pr-template';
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

    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (cwd === undefined) return;

    applyReadHeaders(res);
    try {
      const template = await readGitHubPullRequestTemplate(cwd);
      runtime.generationGuard?.assertOpen();
      res.status(200).json({
        v: 1,
        workspaceCwd: runtime.workspaceCwd,
        template,
      });
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      deps.sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/github/default-branch', async (req, res) => {
    const route = 'GET /workspaces/:workspace/github/default-branch';
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;

    applyReadHeaders(res);
    try {
      runtime.generationGuard?.assertOpen();
      const branch = await getDefaultBranch(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
      );
      runtime.generationGuard?.assertOpen();
      res.status(200).json({ branch: branch ?? 'origin/main' });
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      deps.sendBridgeError(res, err, { route });
    }
  });

  return { invalidatePrsCache, invalidatePrFiles };
}
