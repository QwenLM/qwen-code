/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isValidSessionPrUrl } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  parseGitHubPullRequestTarget,
  type GitHubPullRequestTarget,
} from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import {
  getLocalGitHubRepoConfigStamp,
  resolveLocalGitHubRepoFromConfig,
} from '@qwen-code/qwen-code-core/utils/github-pr-local-repo.js';
import { resolveWorkspacePullRequestUrl } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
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
import { matchesIfNoneMatch } from '../server/if-none-match.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { safeBody } from '../server/request-helpers.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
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
const DEFAULT_STALE_TTL_MS = 300_000;
const DEFAULT_FILES_CACHE_TTL_MS = 30_000;
const MAX_PR_LIST_CACHE_ENTRIES = 64;
const BARE_PR_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;
const HASH_PR_NUMBER_PATTERN = /^#([1-9]\d*)$/;
const PR_LIST_LIMIT_PATTERN = /^[1-9]\d{0,2}$/;
// Keep optional viewed-state enrichment well below the SDK's 30s default
// request timeout so base file lists still arrive on slow GitHub responses.
const VIEWED_FILES_ENRICHMENT_BUDGET_MS = 20_000;
const REPOSITORY_CHANGED_CODE = 'github_repository_changed';
const REPOSITORY_CHANGED_MESSAGE =
  'The repository changed during the request. Reload the pull request and try again.';
const debugLogger = createDebugLogger('GITHUB_PRS');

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

/**
 * Fingerprint of `gh`-relevant environment keys so cached GitHub read
 * snapshots never leak across workspaces with distinct tokens or hosts.
 */
export function envFingerprintForGh(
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

/**
 * Repository scope for files and viewed-node caches. An explicit selector is
 * already the caller's scope; otherwise resolve the checkout's actual GitHub
 * remote so an in-place `git remote set-url` cannot reuse another repo's cache
 * or node ID under the same PR number.
 */
export async function resolveWorkspacePrRepositoryScope(
  cwd: string,
  repo: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<string | undefined> {
  if (repo !== undefined) {
    if (ghRepoArgHost(repo) !== undefined) return `explicit:${repo}`;
    const rawGhHost = env?.['GH_HOST']?.trim();
    const host =
      rawGhHost && rawGhHost.length > 0
        ? canonicalGhRepoHost(rawGhHost)
        : 'github.com';
    return `explicit:${host}/${repo}`;
  }
  const local = await resolveLocalGitHubRepoFromConfig(cwd, env);
  if (local) {
    return inferredRepoScope(local.host, local.owner, local.repo);
  }
  if (!hasHiddenGitConfig(cwd)) return undefined;
  const stamp = await getLocalGitHubRepoConfigStamp(cwd, env);
  return stamp !== undefined
    ? `unresolved:${stamp}`
    : `unresolved:random:${randomUUID()}`;
}

function inferredRepoScope(host: string, owner: string, repo: string): string {
  return `inferred:${canonicalGhRepoHost(host)}/${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

export function repositoryScopeForTarget(
  target: Pick<GitHubPullRequestTarget, 'host' | 'owner' | 'repo'>,
): string {
  return inferredRepoScope(target.host, target.owner, target.repo);
}

function explicitSelectorMatchesTarget(
  selector: string,
  target: Pick<GitHubPullRequestTarget, 'host' | 'owner' | 'repo'>,
): boolean {
  const parts = selector.split('/');
  const owner = target.owner.toLowerCase();
  const repo = target.repo.toLowerCase();
  if (parts.length === 2) {
    return (
      parts[0]!.toLowerCase() === owner && parts[1]!.toLowerCase() === repo
    );
  }
  if (parts.length === 3) {
    return (
      canonicalGhRepoHost(parts[0]!) === canonicalGhRepoHost(target.host) &&
      parts[1]!.toLowerCase() === owner &&
      parts[2]!.toLowerCase() === repo
    );
  }
  return false;
}

export function repositoryScopeMatchesTarget(
  scope: string | undefined,
  target: Pick<GitHubPullRequestTarget, 'host' | 'owner' | 'repo'>,
): boolean {
  if (scope === undefined || scope.startsWith('unresolved:')) return true;
  if (scope.startsWith('inferred:')) {
    return scope === repositoryScopeForTarget(target);
  }
  if (scope.startsWith('explicit:')) {
    return explicitSelectorMatchesTarget(
      scope.slice('explicit:'.length),
      target,
    );
  }
  return false;
}

function sameGitHubPrUrlTarget(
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

export async function repositoryScopeStillCurrent(
  cwd: string,
  expectedScope: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<boolean> {
  if (
    expectedScope === undefined ||
    expectedScope.startsWith('unresolved:random:') ||
    (!expectedScope.startsWith('inferred:') &&
      !expectedScope.startsWith('unresolved:'))
  ) {
    return true;
  }
  return (
    (await resolveWorkspacePrRepositoryScope(cwd, undefined, env)) ===
    expectedScope
  );
}

export function repositoryScopeResolvesSameRepo(
  recorded: string | undefined,
  current: string | undefined,
): boolean {
  if (recorded === current) return true;
  if (recorded === undefined || current === undefined) return false;
  if (recorded.startsWith('unresolved:') && current.startsWith('unresolved:')) {
    return (
      recorded.startsWith('unresolved:random:') ||
      current.startsWith('unresolved:random:')
    );
  }
  if (!current.startsWith('inferred:')) return false;
  const [host, owner, repo] = current.slice('inferred:'.length).split('/');
  if (!host || !owner || !repo) return false;
  if (recorded.startsWith('explicit:')) {
    const selector = recorded.slice('explicit:'.length);
    if (selector.split('/').length === 2 && host !== 'github.com') return false;
  }
  return repositoryScopeMatchesTarget(recorded, { host, owner, repo });
}

function hasHiddenGitConfig(cwd: string): boolean {
  const gitRoot = findGitRoot(cwd);
  if (gitRoot === null) return false;
  try {
    const dotGit = path.join(gitRoot, '.git');
    if (statSync(dotGit).isDirectory()) {
      return existsSync(path.join(dotGit, 'config'));
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * Whether a workspace runtime is still the active, open, trusted generation
 * eligible to commit background SWR refresh results into the read cache.
 */
export function isRuntimeCommitAllowed(
  workspaceRegistry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
): boolean {
  if (!runtime.trusted || runtime.generationGuard?.closed === true) {
    return false;
  }
  if (typeof workspaceRegistry.getEntryByWorkspaceId === 'function') {
    const entry = workspaceRegistry.getEntryByWorkspaceId(runtime.workspaceId);
    if (
      entry === undefined ||
      entry.state !== 'active' ||
      entry.current?.runtime !== runtime ||
      entry.current.guard.closed
    ) {
      return false;
    }
  }
  return true;
}

const runtimeScopeIds = new WeakMap<WorkspaceRuntime, number>();
let nextRuntimeScopeId = 0;

export function runtimeScopeKey(runtime: WorkspaceRuntime): string {
  let id = runtimeScopeIds.get(runtime);
  if (id === undefined) {
    id = ++nextRuntimeScopeId;
    runtimeScopeIds.set(runtime, id);
  }
  return `${runtime.workspaceId}:r${id}`;
}

const REPORT_HEAD_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

function normalizeReportHeadSha(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return REPORT_HEAD_SHA_PATTERN.test(trimmed)
    ? trimmed.toLowerCase()
    : undefined;
}

function collectReportHeadShas(value: unknown, heads: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectReportHeadShas(item, heads);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  const head = normalizeReportHeadSha(record['currentHeadSha']);
  if (head !== undefined) heads.push(head);
  if (Array.isArray(record['reports'])) {
    for (const report of record['reports']) {
      if (
        report === null ||
        typeof report !== 'object' ||
        Array.isArray(report)
      ) {
        continue;
      }
      const reportHead = normalizeReportHeadSha(
        (report as Record<string, unknown>)['currentHeadSha'],
      );
      if (reportHead !== undefined) heads.push(reportHead);
    }
  }
}

export function automationReportsMatchDecisionHead(
  decisionHeadSha: string | undefined,
  reportResult: unknown,
): boolean {
  const expected = normalizeReportHeadSha(decisionHeadSha);
  if (expected === undefined) return true;
  const heads: string[] = [];
  collectReportHeadShas(reportResult, heads);
  if (heads.length === 0) return true;
  return heads.every((head) => {
    const shorter = head.length <= expected.length ? head : expected;
    const longer = head.length <= expected.length ? expected : head;
    return longer.startsWith(shorter);
  });
}

/**
 * Weak ETag (`W/"..."`) over the JSON representation so it survives
 * `gzipJsonResponses` compression (RFC 9110 §8.8.3).
 */
export function computeWeakJsonEtag(payload: unknown): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 24);
  return `W/"pr-${digest}"`;
}

export function sendJsonWithWeakEtag(
  req: Request,
  res: Response,
  payload: unknown,
): void {
  const etag = computeWeakJsonEtag(payload);
  res.set('ETag', etag);
  const rawIfNoneMatch = req.headers['if-none-match'];
  const ifNoneMatch =
    typeof rawIfNoneMatch === 'string' ? rawIfNoneMatch : undefined;
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).json(payload);
}

export interface WorkspacePrFilesReadInfo {
  repoScope: string | undefined;
  prNodeId?: string;
  target?: Pick<GitHubPullRequestTarget, 'host' | 'owner' | 'repo' | 'number'>;
}

export function registerWorkspaceQualifiedGitHubPrsRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    /** Fresh TTL for the cached PR list. Defaults to 60s. */
    cacheTtlMs?: number;
    /** Coalescing/refresh window for the cached PR discussion. Defaults to 30s. */
    discussionCacheTtlMs?: number;
    /** Stale-while-revalidate window after fresh TTL expiry. Defaults to 5min (0 when cacheTtlMs is 0). */
    staleTtlMs?: number;
    /** Fresh TTL for the cached PR files route. Defaults to 30s. */
    filesCacheTtlMs?: number;
    /** Stale-while-revalidate window for the PR files route. Defaults to 5min (0 when filesCacheTtlMs is 0). */
    filesStaleTtlMs?: number;
    /** Maximum cached entries per route before LRU eviction. */
    maxCacheEntries?: number;
    /** Clock override for deterministic cache tests. */
    now?: () => number;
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
    /** Optional override for re-resolving an implicit PR target when local config is unresolved. */
    resolvePullRequestUrl?: typeof resolveWorkspacePullRequestUrl;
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
  latestFilesRepoScope: (
    cwd: string,
    prNumber: number,
  ) => WorkspacePrFilesReadInfo | undefined;
  filesReadScopesFor: (
    cwd: string,
    prNumber: number,
  ) => WorkspacePrFilesReadInfo[];
} {
  const ttlMs = Math.max(0, deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  const staleTtlMs = Math.max(
    0,
    deps.staleTtlMs ?? (ttlMs === 0 ? 0 : DEFAULT_STALE_TTL_MS),
  );
  const filesTtlMs = Math.max(
    0,
    deps.filesCacheTtlMs ?? DEFAULT_FILES_CACHE_TTL_MS,
  );
  const filesStaleTtlMs = Math.max(
    0,
    deps.filesStaleTtlMs ?? (filesTtlMs === 0 ? 0 : DEFAULT_STALE_TTL_MS),
  );
  const discussionTtlMs =
    deps.discussionCacheTtlMs ?? DEFAULT_DISCUSSION_CACHE_TTL_MS;
  const maxCacheEntries = Math.max(
    1,
    deps.maxCacheEntries ?? MAX_PR_LIST_CACHE_ENTRIES,
  );
  const now = deps.now ?? (() => Date.now());
  const fetchViewedFiles =
    deps.fetchViewedFiles ?? fetchWorkspaceGitHubPullRequestViewedFiles;
  const viewedEnrichmentBudgetMs = Math.max(
    0,
    deps.viewedFilesEnrichmentBudgetMs ?? VIEWED_FILES_ENRICHMENT_BUDGET_MS,
  );
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;
  const resolvePullRequestUrl =
    deps.resolvePullRequestUrl ?? resolveWorkspacePullRequestUrl;

  // Closure-scoped, git-root-normalized, per-query PR cache with fresh TTL +
  // stale-while-revalidate (SWR). Normalizing the workspace key via
  // `findGitRoot` lets checkouts and subdirectories of the same repository
  // (with matching gh env fingerprint) share one warm snapshot per query
  // variant. Foreground in-flight loads coalesce across concurrent callers and
  // abort when the last foreground subscriber disconnects; background SWR
  // refreshes run single-flight without blocking callers and only commit if
  // the workspace generation is still open and not invalidated.
  interface CachedPrsOutcome {
    result: FetchGitHubPullRequestsResult;
    fetchedAt: number;
  }
  interface CachedPrsEntry {
    rootKey: string;
    runtime: WorkspaceRuntime;
    outcome: CachedPrsOutcome;
    storedAt: number;
  }
  interface PrsInflightEntry {
    rootKey: string;
    runtime: WorkspaceRuntime;
    promise: Promise<CachedPrsOutcome>;
    abortController: AbortController;
    activeSubscribers: number;
    background: boolean;
  }
  const prsCached = new Map<string, CachedPrsEntry>();
  const prsInflight = new Map<string, PrsInflightEntry>();

  const resolvePrCacheKey = (cwd: string): string => findGitRoot(cwd) ?? cwd;

  const resolvePrCacheEntryKey = (
    runtime: WorkspaceRuntime,
    query: ParsedPrListQuery,
    repoScope: string | undefined,
  ): string =>
    `${resolvePrCacheKey(runtime.workspaceCwd)}\u0000${envFingerprintForGh(runtime.env.effectiveEnv)}\u0000${repoScope ?? ''}\u0000${query.state}\u0000${query.author ?? ''}\u0000${query.search ?? ''}\u0000${query.limit}`;

  const entryRuntimeUsable = (runtime: WorkspaceRuntime): boolean =>
    isRuntimeCommitAllowed(deps.workspaceRegistry, runtime);

  interface CachedPrFilesEntry {
    rootKey: string;
    runtime: WorkspaceRuntime;
    workspaceCwd: string;
    number: number;
    result: FetchGitHubPullRequestFilesResult;
    storedAt: number;
  }
  interface ViewedFilesResolution {
    rootKey: string;
    envFingerprint: string;
    repo: string | undefined;
    prNumber: number;
    url: string;
    host: string;
    prNodeId: string;
  }
  type PrFilesLoadResult =
    | FetchGitHubPullRequestFilesResult
    | { kind: 'repository_unconfirmed' };
  interface PrFilesInflightEntry {
    rootKey: string;
    runtime: WorkspaceRuntime;
    workspaceCwd: string;
    number: number;
    background: boolean;
    promise: Promise<PrFilesLoadResult>;
  }
  const prFilesCached = new Map<string, CachedPrFilesEntry>();
  const prFilesInflight = new Map<string, PrFilesInflightEntry>();
  const filesReadIdentities = new WeakMap<
    FetchGitHubPullRequestFilesResult,
    Omit<WorkspacePrFilesReadInfo, 'repoScope'>
  >();

  const invalidatePrFiles = (cwd: string, prNumber?: number): void => {
    const rootKey = resolvePrCacheKey(cwd);
    for (const [key, entry] of Array.from(prFilesCached.entries())) {
      if (
        (entry.rootKey === rootKey || entry.workspaceCwd === cwd) &&
        (prNumber === undefined || entry.number === prNumber)
      ) {
        prFilesCached.delete(key);
      }
    }
    for (const [key, entry] of Array.from(prFilesInflight.entries())) {
      if (
        (entry.rootKey === rootKey || entry.workspaceCwd === cwd) &&
        (prNumber === undefined || entry.number === prNumber)
      ) {
        prFilesInflight.delete(key);
      }
    }
    deps.onInvalidatePrsCache?.(cwd, prNumber);
  };

  const storePrsCached = (
    cacheKey: string,
    rootKey: string,
    runtime: WorkspaceRuntime,
    outcome: CachedPrsOutcome,
  ): void => {
    if (ttlMs === 0 && staleTtlMs === 0) return;
    if (prsCached.has(cacheKey)) prsCached.delete(cacheKey);
    prsCached.set(cacheKey, {
      rootKey,
      runtime,
      outcome,
      storedAt: outcome.fetchedAt,
    });
    const maxAgeMs = ttlMs + staleTtlMs;
    if (prsCached.size > maxCacheEntries) {
      const current = now();
      for (const [key, entry] of prsCached) {
        if (current - entry.storedAt >= maxAgeMs) {
          prsCached.delete(key);
          if (prsCached.size <= maxCacheEntries) break;
        }
      }
    }
    while (prsCached.size > maxCacheEntries) {
      const oldestKey = prsCached.keys().next().value;
      if (oldestKey === undefined) break;
      prsCached.delete(oldestKey);
    }
  };

  const invalidatePrsCache = (cwd: string, prNumber?: number): void => {
    const rootKey = resolvePrCacheKey(cwd);
    for (const [key, entry] of Array.from(prsCached.entries())) {
      if (entry.rootKey === rootKey) {
        prsCached.delete(key);
      }
    }
    for (const [key, entry] of Array.from(prsInflight.entries())) {
      if (entry.rootKey === rootKey) {
        prsInflight.delete(key);
        if (entry.background) {
          entry.abortController.abort();
        }
      }
    }
    invalidatePrFiles(cwd, prNumber);
  };

  const readPrsCached = (
    cacheKey: string,
  ): { state: 'fresh' | 'stale'; outcome: CachedPrsOutcome } | undefined => {
    const entry = prsCached.get(cacheKey);
    if (!entry) return undefined;
    if (!entryRuntimeUsable(entry.runtime)) {
      prsCached.delete(cacheKey);
      return undefined;
    }
    const age = now() - entry.storedAt;
    if (age < ttlMs) {
      prsCached.delete(cacheKey);
      prsCached.set(cacheKey, entry);
      return { state: 'fresh', outcome: entry.outcome };
    }
    if (staleTtlMs > 0 && age < ttlMs + staleTtlMs) {
      prsCached.delete(cacheKey);
      prsCached.set(cacheKey, entry);
      return { state: 'stale', outcome: entry.outcome };
    }
    prsCached.delete(cacheKey);
    return undefined;
  };

  const startPrsInflight = (
    cacheKey: string,
    rootKey: string,
    runtime: WorkspaceRuntime,
    workspaceCwd: string,
    query: ParsedPrListQuery,
    env: Readonly<Record<string, string | undefined>> | undefined,
    repoScope: string | undefined,
    background: boolean,
    canCommit: () => boolean,
  ): PrsInflightEntry => {
    const abortController = new AbortController();
    const fetchOptions: FetchGitHubPullRequestsOptions = {
      state: query.state,
      limit: query.limit,
      ...(query.author !== undefined ? { author: query.author } : {}),
      ...(query.search !== undefined ? { search: query.search } : {}),
      signal: abortController.signal,
    };
    const entry: PrsInflightEntry = {
      rootKey,
      runtime,
      promise: Promise.resolve({
        result: { kind: 'not_a_repo' },
        fetchedAt: 0,
      }),
      abortController,
      activeSubscribers: 0,
      background,
    };
    prsInflight.set(cacheKey, entry);
    let rawPromise: Promise<FetchGitHubPullRequestsResult>;
    try {
      rawPromise = fetchGitHubPullRequests(workspaceCwd, env, fetchOptions);
    } catch (err) {
      rawPromise = Promise.reject(err);
    }
    entry.promise = rawPromise.then(
      async (rawResult) => {
        const fetchedAt = now();
        let result = rawResult;
        if (
          result.kind === 'ok' &&
          !(await repositoryScopeStillCurrent(workspaceCwd, repoScope, env))
        ) {
          result = {
            kind: 'failed',
            message: 'The repository changed during the request.',
            gitRoot: workspaceCwd,
          };
        }
        if (prsInflight.get(cacheKey) === entry) {
          prsInflight.delete(cacheKey);
          if (
            result.kind === 'ok' &&
            !abortController.signal.aborted &&
            canCommit()
          ) {
            storePrsCached(cacheKey, rootKey, runtime, { result, fetchedAt });
          }
        }
        return { result, fetchedAt };
      },
      (err) => {
        if (prsInflight.get(cacheKey) === entry) {
          prsInflight.delete(cacheKey);
        }
        throw err;
      },
    );
    if (background) {
      entry.promise.catch(() => {});
    }
    return entry;
  };

  type AcquiredPrsLoad =
    | { kind: 'cached'; outcome: CachedPrsOutcome }
    | { kind: 'inflight'; cacheKey: string; entry: PrsInflightEntry };

  const acquirePullRequestsLoad = (
    runtime: WorkspaceRuntime,
    query: ParsedPrListQuery,
    refresh: boolean,
    repoScope: string | undefined,
  ): AcquiredPrsLoad => {
    const rootKey = resolvePrCacheKey(runtime.workspaceCwd);
    const cacheKey = resolvePrCacheEntryKey(runtime, query, repoScope);
    const canCommit = (): boolean =>
      isRuntimeCommitAllowed(deps.workspaceRegistry, runtime);
    const existingEntry = prsInflight.get(cacheKey);
    const existing =
      existingEntry && entryRuntimeUsable(existingEntry.runtime)
        ? existingEntry
        : undefined;
    if (existing) {
      if (!existing.background || refresh) {
        return { kind: 'inflight', cacheKey, entry: existing };
      }
      const cached = readPrsCached(cacheKey);
      if (cached) {
        return { kind: 'cached', outcome: cached.outcome };
      }
      return { kind: 'inflight', cacheKey, entry: existing };
    }
    if (!refresh) {
      const cached = readPrsCached(cacheKey);
      if (cached?.state === 'fresh') {
        return { kind: 'cached', outcome: cached.outcome };
      }
      if (cached?.state === 'stale') {
        if (canCommit()) {
          startPrsInflight(
            cacheKey,
            rootKey,
            runtime,
            runtime.workspaceCwd,
            query,
            runtime.env.effectiveEnv,
            repoScope,
            true,
            canCommit,
          );
        }
        return { kind: 'cached', outcome: cached.outcome };
      }
    }
    const entry = startPrsInflight(
      cacheKey,
      rootKey,
      runtime,
      runtime.workspaceCwd,
      query,
      runtime.env.effectiveEnv,
      repoScope,
      false,
      canCommit,
    );
    return { kind: 'inflight', cacheKey, entry };
  };

  const storePrFilesCached = (
    key: string,
    rootKey: string,
    runtime: WorkspaceRuntime,
    workspaceCwd: string,
    number: number,
    result: FetchGitHubPullRequestFilesResult,
  ): void => {
    if (filesTtlMs === 0 && filesStaleTtlMs === 0) return;
    if (prFilesCached.has(key)) prFilesCached.delete(key);
    prFilesCached.set(key, {
      rootKey,
      runtime,
      workspaceCwd,
      number,
      result,
      storedAt: now(),
    });
    const maxAgeMs = filesTtlMs + filesStaleTtlMs;
    if (prFilesCached.size > maxCacheEntries) {
      const current = now();
      for (const [k, entry] of prFilesCached) {
        if (current - entry.storedAt >= maxAgeMs) {
          prFilesCached.delete(k);
          if (prFilesCached.size <= maxCacheEntries) break;
        }
      }
    }
    while (prFilesCached.size > maxCacheEntries) {
      const oldestKey = prFilesCached.keys().next().value;
      if (oldestKey === undefined) break;
      prFilesCached.delete(oldestKey);
    }
  };

  const readPrFilesCached = (
    key: string,
  ):
    | { state: 'fresh' | 'stale'; result: FetchGitHubPullRequestFilesResult }
    | undefined => {
    const entry = prFilesCached.get(key);
    if (!entry) return undefined;
    if (!entryRuntimeUsable(entry.runtime)) {
      prFilesCached.delete(key);
      return undefined;
    }
    const age = now() - entry.storedAt;
    if (age < filesTtlMs) {
      prFilesCached.delete(key);
      prFilesCached.set(key, entry);
      return { state: 'fresh', result: entry.result };
    }
    if (filesStaleTtlMs > 0 && age < filesTtlMs + filesStaleTtlMs) {
      prFilesCached.delete(key);
      prFilesCached.set(key, entry);
      return { state: 'stale', result: entry.result };
    }
    prFilesCached.delete(key);
    return undefined;
  };

  const startPrFilesInflight = (
    key: string,
    rootKey: string,
    runtime: WorkspaceRuntime,
    workspaceCwd: string,
    cwd: string,
    number: number,
    env: Readonly<Record<string, string | undefined>> | undefined,
    repo: string | undefined,
    repoScope: string | undefined,
    background: boolean,
    canCommit: () => boolean,
  ): PrFilesInflightEntry => {
    const entry: PrFilesInflightEntry = {
      rootKey,
      runtime,
      workspaceCwd,
      number,
      background,
      promise: Promise.resolve({ kind: 'not_a_repo' }),
    };
    prFilesInflight.set(key, entry);
    let observedTarget:
      | Pick<GitHubPullRequestTarget, 'host' | 'owner' | 'repo' | 'number'>
      | undefined;
    const unresolvedScope =
      repo === undefined && repoScope?.startsWith('unresolved:') === true;
    let preReadUrl: string | undefined;
    const repositoryChangedResult: FetchGitHubPullRequestFilesResult = {
      kind: 'failed',
      message: REPOSITORY_CHANGED_MESSAGE,
      reason: 'repository_changed',
      gitRoot: cwd,
    };
    const checkRepository = async (
      actualUrl?: string,
    ): Promise<PrFilesLoadResult | undefined> => {
      if (!unresolvedScope) {
        return (await repositoryScopeStillCurrent(cwd, repoScope, env))
          ? undefined
          : repositoryChangedResult;
      }
      if (
        preReadUrl &&
        actualUrl &&
        !sameGitHubPrUrlTarget(preReadUrl, actualUrl, number)
      ) {
        return repositoryChangedResult;
      }
      if (!canCommit()) throw new WorkspaceGenerationClosedError();
      // Preserve the distinction between a known switch and a failed lookup.
      let resolved;
      try {
        resolved = await resolvePullRequestUrl(cwd, number, {
          ...(env !== undefined ? { env } : {}),
        });
      } catch {
        return { kind: 'repository_unconfirmed' };
      }
      if (resolved.kind === 'error') {
        if (preReadUrl && resolved.reason === 'not_found') {
          return repositoryChangedResult;
        }
        if (!preReadUrl && resolved.reason === 'cli_unavailable') {
          return { kind: 'cli_unavailable' };
        }
        return { kind: 'repository_unconfirmed' };
      }
      if (!preReadUrl) {
        preReadUrl = resolved.url;
        return undefined;
      }
      return sameGitHubPrUrlTarget(preReadUrl, resolved.url, number)
        ? undefined
        : repositoryChangedResult;
    };
    let rawPromise: Promise<{
      result: PrFilesLoadResult;
      viewedResolution?: ViewedFilesResolution;
    }>;
    try {
      rawPromise = (async () => {
        const startedAt = Date.now();
        if (unresolvedScope) {
          const failure = await checkRepository();
          if (failure) return { result: failure };
        }
        if (!canCommit()) throw new WorkspaceGenerationClosedError();
        const base = await fetchGitHubPullRequestFiles(cwd, number, env, repo);
        if (base.kind !== 'ok') {
          return { result: (await checkRepository()) ?? base };
        }
        const { prUrl: rawPrUrl, ...publicFiles } = base.files;
        const rawTarget = rawPrUrl
          ? parseGitHubPullRequestTarget(rawPrUrl)
          : undefined;
        observedTarget = rawTarget
          ? {
              host: rawTarget.host,
              owner: rawTarget.owner,
              repo: rawTarget.repo,
              number: rawTarget.number,
            }
          : undefined;
        const baseFailure = await checkRepository(rawPrUrl);
        if (baseFailure) return { result: baseFailure };
        if (publicFiles.viewedStateStatus !== undefined) {
          return {
            result: { kind: 'ok' as const, files: publicFiles },
          };
        }
        if (prFilesInflight.get(key) !== entry || !canCommit()) {
          return {
            result: {
              kind: 'ok' as const,
              files: {
                ...publicFiles,
                viewedStateStatus: 'unavailable' as const,
              },
            },
          };
        }
        const remainingMs = viewedEnrichmentBudgetMs - (Date.now() - startedAt);
        if (remainingMs <= 0) {
          debugLogger.debug(
            'PR viewed-files lookup skipped: deadline exceeded',
            {
              prNumber: number,
            },
          );
          return {
            result: {
              kind: 'ok' as const,
              files: {
                ...publicFiles,
                viewedStateStatus: 'unavailable' as const,
              },
            },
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
        let viewed: FetchGitHubPullRequestViewedFilesResult | undefined;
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
          viewed = await Promise.race([viewedPromise, timeoutPromise]);
        } catch (err) {
          debugLogger.debug('PR viewed-files lookup threw', {
            prNumber: number,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          clearTimeout(timer);
        }
        const viewedUrl =
          viewed?.kind === 'ok' ? viewed.snapshot.url : undefined;
        const viewedFailure = await checkRepository(viewedUrl ?? rawPrUrl);
        if (viewedFailure) return { result: viewedFailure };
        if (viewed?.kind === 'ok') {
          const merged = mergeGitHubPullRequestViewedFiles(
            publicFiles,
            viewed.snapshot,
          );
          const target = parseGitHubPullRequestTarget(viewed.snapshot.url);
          if (target) {
            observedTarget = {
              host: target.host,
              owner: target.owner,
              repo: target.repo,
              number: target.number,
            };
          }
          const viewedResolution: ViewedFilesResolution | undefined = target
            ? {
                rootKey,
                envFingerprint: envFingerprintForGh(env),
                repo: repoScope,
                prNumber: number,
                url: viewed.snapshot.url,
                host: target.host,
                prNodeId: viewed.snapshot.prNodeId,
              }
            : undefined;
          return {
            result: { kind: 'ok' as const, files: merged },
            ...(viewedResolution !== undefined ? { viewedResolution } : {}),
          };
        }
        if (viewed) {
          debugLogger.debug('PR viewed-files lookup unavailable', {
            prNumber: number,
            reason: viewed.reason,
          });
        }
        return {
          result: {
            kind: 'ok' as const,
            files: {
              ...publicFiles,
              viewedStateStatus: 'unavailable' as const,
            },
          },
        };
      })();
    } catch (err) {
      rawPromise = Promise.reject(err);
    }
    entry.promise = rawPromise.then(
      ({ result, viewedResolution }) => {
        if (result.kind === 'ok') {
          const prNodeId = result.files.prNodeId;
          if (prNodeId !== undefined || observedTarget !== undefined) {
            filesReadIdentities.set(result, {
              ...(prNodeId !== undefined ? { prNodeId } : {}),
              ...(observedTarget !== undefined
                ? { target: observedTarget }
                : {}),
            });
          }
        }
        if (prFilesInflight.get(key) === entry) {
          prFilesInflight.delete(key);
          if (result.kind === 'ok' && canCommit()) {
            if (viewedResolution !== undefined) {
              try {
                deps.onViewedFilesResolved?.(viewedResolution);
              } catch (err) {
                debugLogger.debug('PR viewed-files resolution callback threw', {
                  prNumber: number,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
            storePrFilesCached(
              key,
              rootKey,
              runtime,
              workspaceCwd,
              number,
              result,
            );
          }
        }
        return result;
      },
      (err) => {
        if (prFilesInflight.get(key) === entry) {
          prFilesInflight.delete(key);
        }
        throw err;
      },
    );
    if (background) {
      entry.promise.catch(() => {});
    }
    return entry;
  };

  const getPrFiles = (
    runtime: WorkspaceRuntime,
    cwd: string,
    number: number,
    repo: string | undefined,
    repoScope: string | undefined,
    refresh: boolean,
  ): Promise<PrFilesLoadResult> => {
    const rootKey = resolvePrCacheKey(cwd);
    const key = `${cwd}\u0000${envFingerprintForGh(runtime.env.effectiveEnv)}\u0000${number}\u0000${repoScope ?? ''}`;
    const canCommit = (): boolean =>
      isRuntimeCommitAllowed(deps.workspaceRegistry, runtime);
    const existingEntry = prFilesInflight.get(key);
    const existing =
      existingEntry && entryRuntimeUsable(existingEntry.runtime)
        ? existingEntry
        : undefined;
    if (existing) {
      if (!existing.background || refresh) {
        return existing.promise;
      }
      const cached = readPrFilesCached(key);
      if (cached) return Promise.resolve(cached.result);
      return existing.promise;
    }
    if (!refresh) {
      const cached = readPrFilesCached(key);
      if (cached?.state === 'fresh') {
        return Promise.resolve(cached.result);
      }
      if (cached?.state === 'stale') {
        if (canCommit()) {
          startPrFilesInflight(
            key,
            rootKey,
            runtime,
            runtime.workspaceCwd,
            cwd,
            number,
            runtime.env.effectiveEnv,
            repo,
            repoScope,
            true,
            canCommit,
          );
        }
        return Promise.resolve(cached.result);
      }
    }
    return startPrFilesInflight(
      key,
      rootKey,
      runtime,
      runtime.workspaceCwd,
      cwd,
      number,
      runtime.env.effectiveEnv,
      repo,
      repoScope,
      false,
      canCommit,
    ).promise;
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
      const repoScope = await resolveWorkspacePrRepositoryScope(
        runtime.workspaceCwd,
        undefined,
        runtime.env.effectiveEnv,
      );
      runtime.generationGuard?.assertOpen();
      const acquired = acquirePullRequestsLoad(
        runtime,
        parsedQuery.value,
        refresh,
        repoScope,
      );

      let outcome: CachedPrsOutcome;
      if (acquired.kind === 'cached') {
        outcome = acquired.outcome;
      } else {
        const { cacheKey, entry } = acquired;
        const trackForegroundDisconnect = !entry.background;
        let released = false;
        const onClose = (): void => {
          if (!res.writableEnded) {
            releaseSubscriber?.(true);
          }
        };
        releaseSubscriber = (disconnected: boolean): void => {
          if (!trackForegroundDisconnect || released) return;
          released = true;
          res.off('close', onClose);
          entry.activeSubscribers = Math.max(0, entry.activeSubscribers - 1);
          if (
            disconnected &&
            !entry.background &&
            entry.activeSubscribers === 0
          ) {
            if (prsInflight.get(cacheKey) === entry) {
              prsInflight.delete(cacheKey);
            }
            entry.abortController.abort();
          }
        };
        if (trackForegroundDisconnect) {
          entry.activeSubscribers += 1;
          res.on('close', onClose);
        }
        outcome = await entry.promise;
      }

      const { result, fetchedAt } = outcome;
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
          sendJsonWithWeakEtag(req, res, {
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
      { materialize: false },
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
        { materialize: false },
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
        // gh builds its API base from the selector's host verbatim, so an
        // explicit default port would reach `https://host:443/api/graphql`
        // and answer 422. Hostless and malformed slugs pass through.
        // Uses the same endpoint spelling (`canonicalGhRepoHost`) the trust
        // gate above checked so gate and spawn cannot diverge.
        const effectiveRepo =
          repo === undefined ? undefined : (canonicalGhRepoArg(repo) ?? repo);
        const repoScope = await resolveWorkspacePrRepositoryScope(
          cwd,
          effectiveRepo,
          runtime.env.effectiveEnv,
        );
        runtime.generationGuard?.assertOpen();
        const result = await getPrFiles(
          runtime,
          cwd,
          number,
          effectiveRepo,
          repoScope,
          refresh,
        );
        try {
          runtime.generationGuard?.assertOpen();
        } catch (err) {
          if (sendGenerationClosedError(res, err)) return;
          deps.sendBridgeError(res, err, { route });
          return;
        }
        if (res.writableEnded || res.destroyed) return;
        if (result.kind === 'ok') {
          recordFilesReadScope(
            resolvePrCacheKey(cwd),
            number,
            repoScope,
            filesReadIdentities.get(result),
          );
        }
        switch (result.kind) {
          case 'ok':
            sendJsonWithWeakEtag(req, res, {
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              available: true,
              ...result.files,
            });
            return;
          case 'repository_unconfirmed':
            res.status(502).json({
              error:
                'Could not verify the repository. Reload the pull request and try again.',
              code: 'github_repository_unconfirmed',
              status: 502,
              retryable: true,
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
            if (result.reason === 'repository_changed') {
              res.status(409).json({
                error: REPOSITORY_CHANGED_MESSAGE,
                code: REPOSITORY_CHANGED_CODE,
                status: 409,
                retryable: true,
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
        if (sendGenerationClosedError(res, err)) return;
        if (res.writableEnded || res.destroyed) return;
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
            sendJsonWithWeakEtag(req, res, {
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              available: true,
              discussion: result.discussion,
            });
            return;
          case 'not_a_repo':
            sendJsonWithWeakEtag(req, res, {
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
        { materialize: false },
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
      { materialize: false },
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

  const lastFilesReadScopes = new Map<string, WorkspacePrFilesReadInfo>();
  const filesReadsByScope = new Map<
    string,
    {
      rootKey: string;
      number: number;
      info: WorkspacePrFilesReadInfo;
    }
  >();
  const recordFilesReadScope = (
    rootKey: string,
    number: number,
    repoScope: string | undefined,
    identity?: Omit<WorkspacePrFilesReadInfo, 'repoScope'>,
  ): void => {
    const info: WorkspacePrFilesReadInfo = { repoScope, ...identity };
    const key = `${rootKey}\u0000${number}`;
    lastFilesReadScopes.delete(key);
    lastFilesReadScopes.set(key, info);
    const identityKey =
      identity?.target !== undefined
        ? `${canonicalGhRepoHost(identity.target.host)}/${identity.target.owner.toLowerCase()}/${identity.target.repo.toLowerCase()}#${identity.target.number}|${identity.prNodeId ?? ''}`
        : identity?.prNodeId !== undefined
          ? `node:${identity.prNodeId}`
          : undefined;
    const scopeKey =
      repoScope?.startsWith('unresolved:') === true && identityKey !== undefined
        ? `${rootKey}\u0000${number}\u0000read:${identityKey}`
        : `${rootKey}\u0000${number}\u0000${repoScope ?? ''}`;
    filesReadsByScope.delete(scopeKey);
    filesReadsByScope.set(scopeKey, { rootKey, number, info });
    while (lastFilesReadScopes.size > maxCacheEntries) {
      const oldest = lastFilesReadScopes.keys().next().value;
      if (oldest === undefined) break;
      lastFilesReadScopes.delete(oldest);
    }
    while (filesReadsByScope.size > maxCacheEntries) {
      const oldest = filesReadsByScope.keys().next().value;
      if (oldest === undefined) break;
      filesReadsByScope.delete(oldest);
    }
  };
  const latestFilesRepoScope = (
    cwd: string,
    prNumber: number,
  ): WorkspacePrFilesReadInfo | undefined =>
    lastFilesReadScopes.get(`${resolvePrCacheKey(cwd)}\u0000${prNumber}`);
  const filesReadScopesFor = (
    cwd: string,
    prNumber: number,
  ): WorkspacePrFilesReadInfo[] => {
    const rootKey = resolvePrCacheKey(cwd);
    const reads: WorkspacePrFilesReadInfo[] = [];
    for (const entry of filesReadsByScope.values()) {
      if (entry.rootKey === rootKey && entry.number === prNumber) {
        reads.push(entry.info);
      }
    }
    return reads;
  };

  return {
    invalidatePrsCache,
    invalidatePrFiles,
    latestFilesRepoScope,
    filesReadScopesFor,
  };
}
