/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GITHUB_PR_LIST_LIMIT,
  MAX_PR_LIST_LIMIT,
  canonicalGhRepoHost,
  fetchGitHubPullRequestCommentActivitiesBatch,
  fetchGitHubPullRequestFiles,
  fetchGitHubPullRequestViewsBatch,
  fetchGitHubPullRequests,
  fetchPullRequestByReference,
  isValidGitHubPrAuthor,
  isValidGitHubPrListState,
  isValidGitHubPrSearch,
  pullRequestViewUrl,
  type GitHubPullRequestListState,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  findGitRootWithin,
  readGitHubRepoIdentity,
  resolveVerifiedWorkspaceRepo,
  stripTrailingDotHost,
  urlEndpointHost,
} from './managed-workspace-github-repo.js';
import { fetchManagedGitHubPreview } from './managed-workspace-github-preview.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import {
  isValidSessionPrUrl,
  SESSION_PR_LIST_LIMIT,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  workspaceFileDirectories,
  WorkspaceFileError,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';
import { sanitizeGitHubPrErrorMessage } from './routes/workspace-github-prs.js';
import { isAllowedPrSelectorHost } from './server/pr-watch-gh-hosts.js';

export type ManagedGitHubAuth =
  | { mode: 'token'; token: string; host?: string }
  | { mode: 'local_gh' };

const BARE_PR_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;
const HASH_PR_NUMBER_PATTERN = /^#([1-9]\d{0,8})$/;
const HOST_PATTERN =
  /^(?:\[(?=[0-9a-f:.]*:)[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]{0,253}[a-z0-9])?\.?)(?::([1-9]\d{0,4}))?$/i;
const HOST_MISMATCH_MESSAGE =
  'Pull request host does not match the configured GitHub credential.';
const REMOTE_HOST_MISMATCH_MESSAGE =
  'Repository remote host does not match the configured GitHub credential.';
const REPO_UNRESOLVED_MESSAGE =
  'Unable to determine a single verified GitHub repository for this Workspace.';

const PASSTHROUGH_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'COMSPEC',
  'LANG',
  'LC_ALL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

function refuse(code = 'invalid_request'): never {
  throw new WorkspaceFileError(`managed_github_${code}`);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    refuse('invalid_request');
  }
  return value as Record<string, unknown>;
}

function parseConfiguredHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const match = HOST_PATTERN.exec(trimmed);
  if (!match) refuse('invalid_auth');
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      refuse('invalid_auth');
    }
  }
  const canonical = canonicalGhRepoHost(trimmed);
  if (!canonical) refuse('invalid_auth');
  return stripTrailingDotHost(canonical);
}

function parseAuth(raw: unknown): ManagedGitHubAuth {
  const auth = asObject(raw);
  if (auth['mode'] === 'local_gh') {
    return { mode: 'local_gh' };
  }
  if (auth['mode'] === 'token') {
    const token = auth['token'];
    if (
      typeof token !== 'string' ||
      token.trim().length === 0 ||
      token.length > 4096 ||
      /[\r\n\0]/.test(token)
    ) {
      refuse('invalid_auth');
    }
    let host: string | undefined;
    if (auth['host'] !== undefined && auth['host'] !== null) {
      if (typeof auth['host'] !== 'string') refuse('invalid_auth');
      if (auth['host'].trim().length > 0) {
        host = parseConfiguredHost(auth['host']);
      }
    }
    return { mode: 'token', token: token.trim(), ...(host ? { host } : {}) };
  }
  refuse('invalid_auth');
}

function createIsolatedGhConfigDir(): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = path.join(
      os.tmpdir(),
      `qwen-managed-gh-${randomBytes(16).toString('hex')}`,
    );
    try {
      fs.lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return candidate;
      }
      refuse('invalid_auth');
    }
  }
  refuse('invalid_auth');
}

function applyGitCeiling(
  env: Record<string, string | undefined>,
  workspaceRoot: string | undefined,
  baseEnv: NodeJS.ProcessEnv,
): void {
  if (!workspaceRoot) return;
  const ceiling = path.dirname(workspaceRoot);
  if (!ceiling || ceiling === workspaceRoot) return;
  const existing = baseEnv['GIT_CEILING_DIRECTORIES'];
  env['GIT_CEILING_DIRECTORIES'] = existing
    ? `${ceiling}${path.delimiter}${existing}`
    : ceiling;
}

export function buildManagedGitHubEnv(
  auth: ManagedGitHubAuth,
  baseEnv: NodeJS.ProcessEnv = process.env,
  workspaceRoot?: string,
): Readonly<Record<string, string | undefined>> | undefined {
  if (auth.mode === 'local_gh') {
    if (!workspaceRoot) {
      return undefined;
    }
    // Scrub repository-selection variables (GIT_DIR, GIT_WORK_TREE, ...) so git
    // and gh read the workspace's own checkout instead of an ambient repo.
    const env: Record<string, string | undefined> = gitEnv(baseEnv);
    if (env['GH_CONFIG_DIR'] === undefined && baseEnv['XDG_CONFIG_HOME']) {
      env['GH_CONFIG_DIR'] = path.join(baseEnv['XDG_CONFIG_HOME'], 'gh');
    }
    applyGitCeiling(env, workspaceRoot, baseEnv);
    return env;
  }
  const env: Record<string, string | undefined> = {};
  for (const key of PASSTHROUGH_ENV_KEYS) {
    if (baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }
  applyGitCeiling(env, workspaceRoot, baseEnv);
  // Pin GH_CONFIG_DIR to a fresh, unpredictable non-existent path per invocation
  // so `gh` never reads a host or workspace-planted config.yml/hosts.yml.
  env['GH_CONFIG_DIR'] = createIsolatedGhConfigDir();
  env['GH_TOKEN'] = auth.token;
  if (auth.host) {
    env['GH_HOST'] = auth.host;
    if (auth.host !== 'github.com') {
      env['GH_ENTERPRISE_TOKEN'] = auth.token;
    }
  }
  return env;
}

async function isAllowedTargetHost(
  endpointHost: string | undefined,
  auth: ManagedGitHubAuth,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  options: { allowWorkspaceRemote: boolean },
): Promise<boolean> {
  if (!endpointHost) return false;
  if (auth.mode === 'token') {
    const boundHost = auth.host ? canonicalGhRepoHost(auth.host) : 'github.com';
    return endpointHost === boundHost;
  }
  return isAllowedPrSelectorHost(endpointHost, cwd, env, options);
}

function scrubError(
  rawMessage: string,
  workspaceCwd: string,
  auth: ManagedGitHubAuth,
  binary?: string,
  gitRoot?: string,
): string {
  const withoutSecret =
    auth.mode === 'token' && auth.token
      ? rawMessage.split(auth.token).join('<redacted>')
      : rawMessage;
  return sanitizeGitHubPrErrorMessage(
    withoutSecret,
    workspaceCwd,
    binary,
    gitRoot,
  );
}

function parseReference(raw: unknown): string {
  if (typeof raw !== 'string') refuse('invalid_reference');
  const trimmed = raw.trim();
  if (!trimmed) refuse('invalid_reference');
  if (BARE_PR_NUMBER_PATTERN.test(trimmed)) {
    return trimmed;
  }
  const hashMatch = HASH_PR_NUMBER_PATTERN.exec(trimmed);
  if (hashMatch?.[1]) {
    return hashMatch[1];
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const canonical = pullRequestViewUrl(trimmed);
    if (!canonical || !isValidSessionPrUrl(canonical)) {
      refuse('invalid_reference');
    }
    const host = canonicalGhRepoHost(new URL(canonical).host);
    if (!host) refuse('invalid_reference');
    return canonical;
  }
  refuse('invalid_reference');
}

export async function runManagedWorkspaceGitHub(
  root: string,
  cwdRelative: string,
  rawRequest: unknown,
  expected: { device: string; inode: string },
  sessionScope?: SessionWorkspaceFileScope,
): Promise<Record<string, unknown>> {
  const request = asObject(rawRequest);
  if (
    request['operation'] === 'preview' ||
    request['operation'] === 'previewChecks'
  ) {
    const unavailable = { protocolVersion: 1, kind: 'previewUnavailable' };
    try {
      if (sessionScope || request['protocolVersion'] !== 1) return unavailable;
      const auth = parseAuth(request['auth']);
      if (auth.mode !== 'token' || (auth.host && auth.host !== 'github.com'))
        return unavailable;
      const dirs = await workspaceFileDirectories(
        root,
        cwdRelative,
        expected,
        undefined,
        true,
      );
      const env = buildManagedGitHubEnv(auth, undefined, root)!;
      const before = await readGitHubRepoIdentity(root, dirs, env);
      const result = await fetchManagedGitHubPreview(
        request,
        before.repo,
        dirs.base,
        env,
      );
      const after = await readGitHubRepoIdentity(root, dirs, env);
      return before.key === after.key
        ? { ...result, gitIdentity: before.key }
        : unavailable;
    } catch {
      return unavailable;
    }
  }
  if (request['protocolVersion'] !== 1) {
    refuse('invalid_request');
  }
  const auth = parseAuth(request['auth']);
  const directories = await workspaceFileDirectories(
    root,
    cwdRelative,
    expected,
    sessionScope,
  );
  const cwd = directories.base;
  const gitRootCheck = findGitRootWithin(cwd, root);
  const gitRoot = gitRootCheck.gitRoot;
  const env = buildManagedGitHubEnv(auth, undefined, root);
  const resolveRepo = () =>
    resolveVerifiedWorkspaceRepo(gitRootCheck, env, (host) =>
      isAllowedTargetHost(host, auth, cwd, env, {
        allowWorkspaceRemote: false,
      }),
    );
  const operation = request['operation'];

  if (operation === 'list') {
    let state: GitHubPullRequestListState = 'open';
    if (request['state'] !== undefined && request['state'] !== null) {
      if (
        typeof request['state'] !== 'string' ||
        !isValidGitHubPrListState(request['state'])
      ) {
        refuse('invalid_query');
      }
      state = request['state'];
    }
    let author: string | undefined;
    if (request['author'] !== undefined && request['author'] !== null) {
      if (
        typeof request['author'] !== 'string' ||
        !isValidGitHubPrAuthor(request['author'])
      ) {
        refuse('invalid_query');
      }
      author = request['author'];
    }
    let search: string | undefined;
    if (request['search'] !== undefined && request['search'] !== null) {
      if (
        typeof request['search'] !== 'string' ||
        !isValidGitHubPrSearch(request['search'])
      ) {
        refuse('invalid_query');
      }
      search = request['search'].trim();
    }
    let limit = GITHUB_PR_LIST_LIMIT;
    if (request['limit'] !== undefined && request['limit'] !== null) {
      const num = Number(request['limit']);
      if (!Number.isInteger(num) || num < 1 || num > MAX_PR_LIST_LIMIT) {
        refuse('invalid_query');
      }
      limit = num;
    }
    const verifiedRepo = await resolveRepo();
    if (verifiedRepo.kind === 'not_a_repo') {
      await directories.verify();
      return { protocolVersion: 1, kind: 'not_a_repo' };
    }
    if (verifiedRepo.kind === 'host_mismatch') {
      await directories.verify();
      return {
        protocolVersion: 1,
        kind: 'failed',
        message: REMOTE_HOST_MISMATCH_MESSAGE,
      };
    }
    if (verifiedRepo.kind === 'unresolved') {
      await directories.verify();
      return {
        protocolVersion: 1,
        kind: 'failed',
        message: REPO_UNRESOLVED_MESSAGE,
      };
    }
    const result = await fetchGitHubPullRequests(cwd, env, {
      state,
      ...(author !== undefined ? { author } : {}),
      ...(search !== undefined ? { search } : {}),
      limit,
      repo: verifiedRepo.repo,
    });
    await directories.verify();
    if (result.kind === 'ok') {
      return {
        protocolVersion: 1,
        kind: 'ok',
        pullRequests: result.pullRequests,
        truncated: result.pullRequests.length >= limit,
        limit,
      };
    }
    if (result.kind === 'not_a_repo' || result.kind === 'cli_unavailable') {
      return { protocolVersion: 1, kind: result.kind };
    }
    return {
      protocolVersion: 1,
      kind: result.kind,
      message: scrubError(
        result.message,
        cwd,
        auth,
        result.binary,
        result.gitRoot ?? gitRoot,
      ),
    };
  }

  if (operation === 'resolve') {
    const reference = parseReference(request['ref']);
    let resolvedRepo: string | undefined;
    if (/^https?:\/\//i.test(reference)) {
      const targetHost = urlEndpointHost(reference);
      if (
        !(await isAllowedTargetHost(targetHost, auth, cwd, env, {
          allowWorkspaceRemote: !gitRootCheck.escaped,
        }))
      ) {
        await directories.verify();
        return {
          protocolVersion: 1,
          kind: 'error',
          reason: 'failed',
        };
      }
    } else {
      const verifiedRepo = await resolveRepo();
      if (verifiedRepo.kind !== 'ok') {
        await directories.verify();
        return {
          protocolVersion: 1,
          kind: 'error',
          reason: 'failed',
        };
      }
      resolvedRepo = verifiedRepo.repo;
    }
    const result = await fetchPullRequestByReference(cwd, reference, env, {
      ...(resolvedRepo !== undefined ? { repo: resolvedRepo } : {}),
      skipGitRootLookup: true,
    });
    await directories.verify();
    if (result.status === 'pr') {
      return {
        protocolVersion: 1,
        kind: 'ok',
        pr: {
          number: result.number,
          url: result.url,
          state: result.state,
        },
      };
    }
    return {
      protocolVersion: 1,
      kind: 'error',
      reason: result.reason,
    };
  }

  if (operation === 'files') {
    const prNumber = Number(request['number']);
    if (!Number.isInteger(prNumber) || prNumber < 1 || prNumber > 999_999_999) {
      refuse('invalid_pr_number');
    }
    const verifiedRepo = await resolveRepo();
    if (verifiedRepo.kind === 'not_a_repo') {
      await directories.verify();
      return { protocolVersion: 1, kind: 'not_a_repo' };
    }
    if (verifiedRepo.kind === 'host_mismatch') {
      await directories.verify();
      return {
        protocolVersion: 1,
        kind: 'failed',
        message: REMOTE_HOST_MISMATCH_MESSAGE,
      };
    }
    if (verifiedRepo.kind === 'unresolved') {
      await directories.verify();
      return {
        protocolVersion: 1,
        kind: 'failed',
        message: REPO_UNRESOLVED_MESSAGE,
      };
    }
    const result = await fetchGitHubPullRequestFiles(
      cwd,
      prNumber,
      env,
      verifiedRepo.repo,
    );
    await directories.verify();
    if (result.kind === 'ok') {
      return {
        protocolVersion: 1,
        kind: 'ok',
        files: result.files.files,
        hiddenCount: result.files.hiddenCount,
        additions: result.files.additions,
        deletions: result.files.deletions,
        headSha: result.files.headSha,
      };
    }
    if (result.kind === 'not_a_repo' || result.kind === 'cli_unavailable') {
      return { protocolVersion: 1, kind: result.kind };
    }
    return {
      protocolVersion: 1,
      kind: result.kind,
      message: scrubError(
        result.message,
        cwd,
        auth,
        result.binary,
        result.gitRoot ?? gitRoot,
      ),
    };
  }

  if (operation === 'refresh') {
    const rawUrls = request['urls'];
    if (
      !Array.isArray(rawUrls) ||
      rawUrls.length === 0 ||
      rawUrls.length > SESSION_PR_LIST_LIMIT
    ) {
      refuse('invalid_urls');
    }
    const urls: string[] = [];
    for (const entry of rawUrls) {
      if (typeof entry !== 'string') refuse('invalid_urls');
      const canonical = pullRequestViewUrl(entry);
      if (!canonical || !isValidSessionPrUrl(canonical)) {
        refuse('invalid_urls');
      }
      urls.push(canonical);
    }
    const allowedUrls: string[] = [];
    const disallowedUrls = new Set<string>();
    for (const url of urls) {
      const targetHost = urlEndpointHost(url);
      const allowed = await isAllowedTargetHost(targetHost, auth, cwd, env, {
        allowWorkspaceRemote: false,
      });
      if (allowed) {
        allowedUrls.push(url);
      } else {
        disallowedUrls.add(url);
      }
    }
    const [viewsMap, activitiesMap] =
      allowedUrls.length > 0
        ? await Promise.all([
            fetchGitHubPullRequestViewsBatch(allowedUrls, cwd, env),
            fetchGitHubPullRequestCommentActivitiesBatch(allowedUrls, cwd, env),
          ])
        : [new Map(), new Map()];
    await directories.verify();
    const observedAt = new Date().toISOString();
    const results: Array<Record<string, unknown>> = [];
    for (const url of urls) {
      if (disallowedUrls.has(url)) {
        results.push({
          url,
          requestedUrl: url,
          kind: 'failed',
          message: HOST_MISMATCH_MESSAGE,
        });
        continue;
      }
      const viewResult = viewsMap.get(url);
      const activityResult = activitiesMap.get(url);
      if (viewResult?.kind === 'ok') {
        const view = viewResult.view;
        const activity: Record<string, unknown> = {
          observedAt,
          ...(view.headSha ? { headSha: view.headSha } : {}),
          ...(view.isDraft !== undefined ? { isDraft: view.isDraft } : {}),
          ...(view.mergeable ? { mergeable: view.mergeable } : {}),
          ...(view.mergeStateStatus
            ? { mergeStateStatus: view.mergeStateStatus }
            : {}),
          checks: view.checks,
          ...(view.failingChecks.length > 0
            ? { failingChecks: view.failingChecks }
            : {}),
          ...(view.failingChecksTotal !== undefined
            ? { failingChecksTotal: view.failingChecksTotal }
            : {}),
          ...(view.pendingChecks && view.pendingChecks.length > 0
            ? { pendingChecks: view.pendingChecks }
            : {}),
          ...(view.pendingChecksTotal !== undefined
            ? { pendingChecksTotal: view.pendingChecksTotal }
            : {}),
          ...(view.reviewDecision
            ? { reviewDecision: view.reviewDecision }
            : {}),
        };
        if (activityResult?.kind === 'ok') {
          activity['commentsObservedAt'] = observedAt;
          if (activityResult.reviewDecision) {
            activity['reviewDecision'] = activityResult.reviewDecision;
          }
          if (activityResult.latestComment) {
            activity['latestComment'] = activityResult.latestComment;
          }
          if (activityResult.verification) {
            activity['verification'] = activityResult.verification;
          }
          if (activityResult.unresolvedReviewThreads !== undefined) {
            activity['unresolvedReviewThreads'] =
              activityResult.unresolvedReviewThreads;
          }
          if (activityResult.unresolvedReviewThreadsTruncated) {
            activity['unresolvedReviewThreadsTruncated'] = true;
          }
          if (
            activityResult.approvedBy &&
            activityResult.approvedBy.length > 0
          ) {
            activity['approvedBy'] = activityResult.approvedBy;
            activity['approvedByTotal'] = activityResult.approvedBy.length;
          }
        }
        results.push({
          url: view.url,
          requestedUrl: url,
          kind: 'ok',
          state: view.state,
          ...(view.isDraft !== undefined ? { isDraft: view.isDraft } : {}),
          ...(view.headRefName ? { headRefName: view.headRefName } : {}),
          ...(view.baseRefName ? { baseRefName: view.baseRefName } : {}),
          ...(view.mergeStateStatus
            ? { mergeStateStatus: view.mergeStateStatus }
            : {}),
          activity,
        });
      } else {
        results.push({
          url,
          requestedUrl: url,
          kind: viewResult?.kind ?? 'failed',
          message:
            viewResult &&
            'message' in viewResult &&
            typeof viewResult.message === 'string'
              ? scrubError(
                  viewResult.message,
                  cwd,
                  auth,
                  'binary' in viewResult &&
                    typeof viewResult.binary === 'string'
                    ? viewResult.binary
                    : undefined,
                  gitRoot,
                )
              : 'Failed to refresh pull request status.',
        });
      }
    }
    return {
      protocolVersion: 1,
      kind: 'ok',
      results,
    };
  }

  refuse('unsupported_operation');
}
