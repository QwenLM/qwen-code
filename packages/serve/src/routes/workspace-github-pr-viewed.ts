/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Application, Request, RequestHandler, Response } from 'express';
import { parseGitHubPullRequestTarget } from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import { resolveWorkspacePullRequestUrl } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import {
  fetchGitHubPullRequestNodeId,
  setGitHubPullRequestFileViewedState,
  validateGitHubPullRequestViewedFilePath,
} from '@qwen-code/qwen-code-core/utils/github-pr-viewed-files.js';
import {
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  fetchRemoteWebUrl,
  ghRepoArgHost,
  isSafeGhRepoArg,
  pullRequestViewUrl,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { safeBody } from '../server/request-helpers.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  mapActionFailureToHttp,
  sendActionError,
} from './session-pr-actions-route.js';
import {
  repositoryScopeResolvesSameRepo,
  repositoryScopeStillCurrent,
  resolveWorkspacePrRepositoryScope,
  type WorkspacePrFilesReadInfo,
} from './workspace-github-prs.js';

export const WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY =
  'workspace_github_pr_viewed_files' as const;

const POSITIVE_INT_RE = /^[1-9]\d{0,8}$/;
const VIEWED_ALLOWED_KEYS = new Set([
  'path',
  'viewed',
  'repo',
  'expectedPrNodeId',
]);
const DEFAULT_PR_NODE_ID_TTL_MS = 5 * 60_000;
const DEFAULT_PR_NODE_ID_MAX_ENTRIES = 128;

export interface CachedPrNodeIdEntry {
  url: string;
  host: string;
  prNodeId: string;
  storedAt: number;
}

export interface PrNodeIdCache {
  get(
    rootKey: string,
    envFingerprint: string,
    repo: string | undefined,
    prNumber: number,
  ): CachedPrNodeIdEntry | undefined;
  set(
    rootKey: string,
    envFingerprint: string,
    repo: string | undefined,
    prNumber: number,
    entry: Omit<CachedPrNodeIdEntry, 'storedAt'>,
  ): void;
  delete(
    rootKey: string,
    envFingerprint: string,
    repo: string | undefined,
    prNumber: number,
  ): void;
  invalidateRoot(rootKey: string, prNumber?: number): void;
}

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

export function createPrNodeIdCache(options?: {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}): PrNodeIdCache {
  const ttlMs = Math.max(0, options?.ttlMs ?? DEFAULT_PR_NODE_ID_TTL_MS);
  const maxEntries = Math.max(
    1,
    options?.maxEntries ?? DEFAULT_PR_NODE_ID_MAX_ENTRIES,
  );
  const now = options?.now ?? (() => Date.now());
  const entries = new Map<
    string,
    { rootKey: string; prNumber: number; value: CachedPrNodeIdEntry }
  >();

  const makeKey = (
    rootKey: string,
    envFingerprint: string,
    repo: string | undefined,
    prNumber: number,
  ): string =>
    `${rootKey}\u0000${envFingerprint}\u0000${repo ?? ''}\u0000${prNumber}`;

  return {
    get(rootKey, envFingerprint, repo, prNumber) {
      const key = makeKey(rootKey, envFingerprint, repo, prNumber);
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (now() - hit.value.storedAt >= ttlMs) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, hit);
      return hit.value;
    },
    set(rootKey, envFingerprint, repo, prNumber, entry) {
      const key = makeKey(rootKey, envFingerprint, repo, prNumber);
      entries.delete(key);
      entries.set(key, {
        rootKey,
        prNumber,
        value: { ...entry, storedAt: now() },
      });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    delete(rootKey, envFingerprint, repo, prNumber) {
      entries.delete(makeKey(rootKey, envFingerprint, repo, prNumber));
    },
    invalidateRoot(rootKey, prNumber) {
      for (const [key, item] of Array.from(entries.entries())) {
        if (
          item.rootKey === rootKey &&
          (prNumber === undefined || item.prNumber === prNumber)
        ) {
          entries.delete(key);
        }
      }
    },
  };
}

export interface WorkspaceGitHubPrViewedRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  prNodeIdCache?: PrNodeIdCache;
  latestFilesRepoScope?: (
    cwd: string,
    prNumber: number,
  ) => WorkspacePrFilesReadInfo | undefined;
  filesReadScopesFor?: (
    cwd: string,
    prNumber: number,
  ) => WorkspacePrFilesReadInfo[];
  onPrViewedMutated?: (workspaceCwd: string, prNumber: number) => void;
  resolvePullRequestUrl?: typeof resolveWorkspacePullRequestUrl;
  resolvePrNodeId?: typeof fetchGitHubPullRequestNodeId;
  setFileViewedState?: typeof setGitHubPullRequestFileViewedState;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  getRemoteWebUrl?: typeof fetchRemoteWebUrl;
}

function filesReadTargetMatches(
  read: WorkspacePrFilesReadInfo | undefined,
  targetUrl: string,
  prNodeId: string,
): boolean {
  if (read === undefined) return true;
  if (read.prNodeId !== undefined && read.prNodeId !== prNodeId) return false;
  if (read.target !== undefined) {
    const actual = parseGitHubPullRequestTarget(targetUrl);
    if (
      !actual ||
      canonicalGhRepoHost(actual.host) !==
        canonicalGhRepoHost(read.target.host) ||
      actual.owner.toLowerCase() !== read.target.owner.toLowerCase() ||
      actual.repo.toLowerCase() !== read.target.repo.toLowerCase() ||
      actual.number !== read.target.number
    ) {
      return false;
    }
  }
  return true;
}

function parsePositiveIntParam(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !POSITIVE_INT_RE.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parseOptionalSelectorString(
  raw: unknown,
  field: string,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, message: `\`${field}\` must be a non-empty string.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: `\`${field}\` must be a non-empty string.` };
  }
  return { ok: true, value: trimmed };
}

function assertRuntimeOpenOrRespond(
  deps: WorkspaceGitHubPrViewedRouteDeps,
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

async function resolveTrustedWorkspaceRuntime(
  deps: WorkspaceGitHubPrViewedRouteDeps,
  req: Request,
  res: Response,
  route: string,
): Promise<WorkspaceRuntime | null> {
  const runtime = await resolveWorkspaceRuntimeFromParam(
    deps.workspaceRegistry,
    req,
    res,
  );
  if (!runtime) return null;
  if (!requireTrustedWorkspaceRuntime(runtime, res)) return null;
  if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return null;
  if (res.writableEnded || res.destroyed) return null;
  return runtime;
}

async function repoSelectorHostProblem(
  repoSlug: string | undefined,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  isAllowedHost: typeof isAllowedPrSelectorHost,
  getRemoteWebUrl: typeof fetchRemoteWebUrl,
): Promise<string | undefined> {
  if (repoSlug === undefined) return undefined;
  const repoHost = ghRepoArgHost(repoSlug);
  if (repoHost !== undefined) {
    return (await isAllowedHost(repoHost, cwd, env))
      ? undefined
      : 'pull request host is not configured for this workspace';
  }
  if (env?.['GH_HOST']?.trim()) return undefined;
  const remoteUrl = await getRemoteWebUrl(cwd, env);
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

/**
 * Registers `POST /workspaces/:workspace/github/prs/:number/files/viewed`.
 *
 * Ownership: `selected-runtime` (strictly scoped to `:workspace`, requiring a
 * trusted workspace runtime and open `generationGuard`; executes against
 * `runtime.workspaceCwd` and never falls into an offline worktree `cwd` or
 * falls back to the primary runtime).
 */
export function registerWorkspaceGitHubPrViewedRoutes(
  app: Application,
  deps: WorkspaceGitHubPrViewedRouteDeps,
): void {
  const resolvePullRequestUrl =
    deps.resolvePullRequestUrl ?? resolveWorkspacePullRequestUrl;
  const resolvePrNodeId = deps.resolvePrNodeId ?? fetchGitHubPullRequestNodeId;
  const setFileViewedState =
    deps.setFileViewedState ?? setGitHubPullRequestFileViewedState;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;
  const getRemoteWebUrl = deps.getRemoteWebUrl ?? fetchRemoteWebUrl;
  const prNodeIdCache = deps.prNodeIdCache ?? createPrNodeIdCache();

  app.post(
    '/workspaces/:workspace/github/prs/:number/files/viewed',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/github/prs/:number/files/viewed';
      const runtime = await resolveTrustedWorkspaceRuntime(
        deps,
        req,
        res,
        route,
      );
      if (!runtime) return;

      const prNumber = parsePositiveIntParam(req.params['number']);
      if (prNumber === undefined) {
        sendActionError(res, {
          status: 400,
          code: 'invalid_pr_number',
          message: 'PR number must be a positive integer.',
          retryable: false,
        });
        return;
      }

      const rawBody = safeBody(req);
      if (rawBody === null || Array.isArray(rawBody)) {
        sendActionError(res, {
          status: 400,
          code: 'invalid_pr_action',
          message: 'Request body must be a JSON object.',
          retryable: false,
        });
        return;
      }
      for (const key of Object.keys(rawBody)) {
        if (!VIEWED_ALLOWED_KEYS.has(key)) {
          sendActionError(res, {
            status: 400,
            code: 'invalid_pr_action',
            message: `Unknown field \`${key}\` in PR viewed-file request.`,
            retryable: false,
          });
          return;
        }
      }

      const pathCheck = validateGitHubPullRequestViewedFilePath(
        rawBody['path'],
      );
      if (pathCheck.kind === 'error') {
        sendActionError(res, {
          status: 400,
          code: 'invalid_pr_action',
          message: pathCheck.message,
          retryable: false,
        });
        return;
      }
      if (typeof rawBody['viewed'] !== 'boolean') {
        sendActionError(res, {
          status: 400,
          code: 'invalid_pr_action',
          message: '`viewed` must be a boolean.',
          retryable: false,
        });
        return;
      }
      const viewed = rawBody['viewed'];
      const bodyExpectedPrNodeId = parseOptionalSelectorString(
        rawBody['expectedPrNodeId'],
        'expectedPrNodeId',
      );
      if (!bodyExpectedPrNodeId.ok) {
        sendActionError(res, {
          status: 400,
          code: 'invalid_pr_action',
          message: bodyExpectedPrNodeId.message,
          retryable: false,
        });
        return;
      }
      const expectedPrNodeId = bodyExpectedPrNodeId.value;

      const bodyRepo = parseOptionalSelectorString(rawBody['repo'], 'repo');
      if (!bodyRepo.ok) {
        sendActionError(res, {
          status: 400,
          code: 'invalid_pr_reference',
          message: bodyRepo.message,
          retryable: false,
        });
        return;
      }
      const queryRepo = parseOptionalSelectorString(req.query['repo'], 'repo');
      if (!queryRepo.ok) {
        sendActionError(res, {
          status: 400,
          code: 'invalid_pr_reference',
          message: queryRepo.message,
          retryable: false,
        });
        return;
      }
      if (
        bodyRepo.value !== undefined &&
        queryRepo.value !== undefined &&
        bodyRepo.value !== queryRepo.value
      ) {
        sendActionError(res, {
          status: 400,
          code: 'invalid_pr_reference',
          message: '`repo` in request body conflicts with query parameter.',
          retryable: false,
        });
        return;
      }

      const rawRepo = bodyRepo.value ?? queryRepo.value;
      let canonicalRepo: string | undefined;
      if (rawRepo !== undefined) {
        if (!isSafeGhRepoArg(rawRepo)) {
          sendActionError(res, {
            status: 400,
            code: 'invalid_pr_reference',
            message: 'Invalid pull request repository.',
            retryable: false,
          });
          return;
        }
        canonicalRepo = canonicalGhRepoArg(rawRepo) ?? rawRepo;
      }

      const cwd = runtime.workspaceCwd;
      const env = runtime.env.effectiveEnv;

      try {
        const hostProblem = await repoSelectorHostProblem(
          canonicalRepo,
          cwd,
          env,
          isAllowedHost,
          getRemoteWebUrl,
        );
        if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
        if (hostProblem !== undefined) {
          sendActionError(res, {
            status: 400,
            code: 'invalid_pr_reference',
            message: hostProblem,
            retryable: false,
          });
          return;
        }
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
        return;
      }

      const rootKey = findGitRoot(cwd) ?? cwd;
      const envFp = envFingerprintForGh(env);
      const repoScope = await resolveWorkspacePrRepositoryScope(
        cwd,
        canonicalRepo,
        env,
      );
      if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
      const isImplicitScope = (scope: string | undefined): boolean =>
        scope?.startsWith('inferred:') === true ||
        scope?.startsWith('unresolved:') === true;
      const latestRead =
        canonicalRepo === undefined
          ? deps.latestFilesRepoScope?.(cwd, prNumber)
          : undefined;
      const legacyReads =
        expectedPrNodeId === undefined && canonicalRepo === undefined
          ? (deps.filesReadScopesFor?.(cwd, prNumber) ??
            (latestRead ? [latestRead] : []))
          : [];
      const implicitReads = legacyReads.filter((read) =>
        isImplicitScope(read.repoScope),
      );
      const implicitRead =
        repoScope?.startsWith('unresolved:') === true
          ? implicitReads[implicitReads.length - 1]
          : implicitReads.find((read) =>
              repositoryScopeResolvesSameRepo(read.repoScope, repoScope),
            );
      const legacyRead =
        expectedPrNodeId !== undefined || canonicalRepo !== undefined
          ? undefined
          : repoScope?.startsWith('unresolved:') === true
            ? (implicitRead ?? latestRead)
            : implicitReads.length > 0
              ? (implicitRead ?? implicitReads[implicitReads.length - 1])
              : (legacyReads.find((read) => read.repoScope === repoScope) ??
                legacyReads.find(
                  (read) =>
                    read.repoScope !== undefined &&
                    !read.repoScope.startsWith('unresolved:') &&
                    repositoryScopeResolvesSameRepo(read.repoScope, repoScope),
                ) ??
                latestRead);
      const sendStaleRepoScope = (): void => {
        sendActionError(res, {
          status: 409,
          code: 'github_action_failed',
          message:
            'The workspace repository changed since the files were loaded. Reload the pull request and try again.',
          retryable: true,
        });
      };
      const implicitTargetKeys = new Set<string>();
      const implicitNodeIds = new Set<string>();
      for (const read of implicitReads) {
        if (read.target) {
          implicitTargetKeys.add(
            `${canonicalGhRepoHost(read.target.host)}/${read.target.owner.toLowerCase()}/${read.target.repo.toLowerCase()}#${read.target.number}`,
          );
        }
        if (read.prNodeId) implicitNodeIds.add(read.prNodeId);
      }
      const conflictingImplicitReads =
        expectedPrNodeId === undefined &&
        canonicalRepo === undefined &&
        isImplicitScope(repoScope) &&
        (implicitTargetKeys.size > 1 || implicitNodeIds.size > 1);
      if (
        conflictingImplicitReads ||
        (expectedPrNodeId === undefined &&
          canonicalRepo === undefined &&
          legacyRead !== undefined &&
          !repositoryScopeResolvesSameRepo(legacyRead.repoScope, repoScope))
      ) {
        sendStaleRepoScope();
        return;
      }
      const targetStillCurrent = (url: string, nodeId: string): boolean =>
        expectedPrNodeId !== undefined
          ? expectedPrNodeId === nodeId
          : legacyRead?.repoScope?.startsWith('unresolved:') === true
            ? filesReadTargetMatches(legacyRead, url, nodeId)
            : true;
      const sendStaleTarget = (): void => {
        sendActionError(res, {
          status: 409,
          code: 'github_action_failed',
          message:
            'The pull request changed since the files were loaded. Reload the pull request and try again.',
          retryable: true,
        });
      };

      const resolveFreshPrUrl = async (): Promise<
        { ok: true; url: string; host: string } | { ok: false; handled: true }
      > => {
        if (canonicalRepo !== undefined) {
          const explicitHost = ghRepoArgHost(canonicalRepo);
          if (explicitHost !== undefined) {
            const url = pullRequestViewUrl(
              `https://${canonicalRepo}/pull/${prNumber}`,
            );
            const target = url ? parseGitHubPullRequestTarget(url) : undefined;
            if (url && target && target.number === prNumber) {
              return { ok: true, url, host: target.host };
            }
          }
        }
        const resolved = await resolvePullRequestUrl(cwd, prNumber, {
          ...(canonicalRepo !== undefined ? { repo: canonicalRepo } : {}),
          env,
        });
        if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) {
          return { ok: false, handled: true };
        }
        if (resolved.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(resolved.reason, resolved.message, cwd, {
              binary: resolved.binary,
              isMutation: false,
            }),
          );
          return { ok: false, handled: true };
        }
        const target = parseGitHubPullRequestTarget(resolved.url);
        if (!target || target.number !== prNumber) {
          sendActionError(res, {
            status: 502,
            code: 'github_action_failed',
            message: 'GitHub returned an invalid pull request URL.',
            retryable: false,
          });
          return { ok: false, handled: true };
        }
        if (
          canonicalRepo === undefined &&
          !(await repositoryScopeStillCurrent(cwd, repoScope, env))
        ) {
          sendActionError(res, {
            status: 409,
            code: 'github_action_failed',
            message:
              'The target repository changed during the request. Reload the pull request and try again.',
            retryable: true,
          });
          return { ok: false, handled: true };
        }
        const hostAllowed = await isAllowedHost(target.host, cwd, env);
        if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) {
          return { ok: false, handled: true };
        }
        if (!hostAllowed) {
          sendActionError(res, {
            status: 400,
            code: 'invalid_pr_reference',
            message: 'pull request host is not configured for this workspace',
            retryable: false,
          });
          return { ok: false, handled: true };
        }
        return { ok: true, url: resolved.url, host: target.host };
      };

      try {
        let targetUrl: string | undefined;
        let targetHost: string | undefined;
        let result: Awaited<ReturnType<typeof setFileViewedState>> | undefined;

        let cached = prNodeIdCache.get(rootKey, envFp, repoScope, prNumber);
        if (cached !== undefined) {
          const cachedTarget = parseGitHubPullRequestTarget(cached.url);
          if (!cachedTarget || cachedTarget.number !== prNumber) {
            prNodeIdCache.delete(rootKey, envFp, repoScope, prNumber);
            cached = undefined;
          }
        }
        if (cached !== undefined) {
          const cachedHostAllowed = await isAllowedHost(cached.host, cwd, env);
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          if (!cachedHostAllowed) {
            prNodeIdCache.delete(rootKey, envFp, repoScope, prNumber);
            sendActionError(res, {
              status: 400,
              code: 'invalid_pr_reference',
              message: 'pull request host is not configured for this workspace',
              retryable: false,
            });
            return;
          }
          if (!targetStillCurrent(cached.url, cached.prNodeId)) {
            sendStaleTarget();
            return;
          }
          const attempt = await setFileViewedState(cached.url, cwd, {
            path: pathCheck.path,
            viewed,
            prNodeId: cached.prNodeId,
            env,
          });
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          if (attempt.kind === 'error' && attempt.reason === 'not_found') {
            prNodeIdCache.delete(rootKey, envFp, repoScope, prNumber);
          } else {
            result = attempt;
            targetUrl = cached.url;
            targetHost = cached.host;
          }
        }

        if (result === undefined) {
          const fresh = await resolveFreshPrUrl();
          if (!fresh.ok) return;
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          targetUrl = fresh.url;
          targetHost = fresh.host;
          // Resolve the PR node ID separately so the generation guard is
          // re-checked after that await and before any mutation can start.
          const resolvedNode = await resolvePrNodeId(fresh.url, cwd, { env });
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          if (resolvedNode.kind === 'error') {
            sendActionError(
              res,
              mapActionFailureToHttp(
                resolvedNode.reason,
                resolvedNode.message,
                cwd,
                {
                  binary: resolvedNode.binary,
                  isMutation: false,
                },
              ),
            );
            return;
          }
          if (!targetStillCurrent(fresh.url, resolvedNode.prNodeId)) {
            sendStaleTarget();
            return;
          }
          result = await setFileViewedState(fresh.url, cwd, {
            path: pathCheck.path,
            viewed,
            prNodeId: resolvedNode.prNodeId,
            env,
          });
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
        }

        if (result.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(result.reason, result.message, cwd, {
              binary: result.binary,
              isMutation: true,
            }),
          );
          return;
        }

        if (targetUrl && targetHost) {
          prNodeIdCache.set(rootKey, envFp, repoScope, prNumber, {
            url: targetUrl,
            host: targetHost,
            prNodeId: result.prNodeId,
          });
        }
        deps.onPrViewedMutated?.(runtime.workspaceCwd, prNumber);

        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          prNumber,
          prNodeId: result.prNodeId,
          path: result.path,
          viewed: result.viewed,
          viewedState: result.viewedState,
        });
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      }
    },
  );
}
