/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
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

export type ManagedGitHubAuth =
  | { mode: 'token'; token: string; host?: string }
  | { mode: 'local_gh' };

const BARE_PR_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;
const HASH_PR_NUMBER_PATTERN = /^#([1-9]\d{0,8})$/;
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,253}[a-z0-9])?$/i;

const ISOLATED_GH_CONFIG_DIR = path.join(
  os.tmpdir(),
  'qwen-managed-gh-isolated-config-never-exists',
);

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
      const trimmed = auth['host'].trim().toLowerCase();
      if (trimmed.length > 0) {
        if (!HOST_PATTERN.test(trimmed)) refuse('invalid_auth');
        host = trimmed;
      }
    }
    return { mode: 'token', token: token.trim(), ...(host ? { host } : {}) };
  }
  refuse('invalid_auth');
}

export function buildManagedGitHubEnv(
  auth: ManagedGitHubAuth,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Readonly<Record<string, string | undefined>> | undefined {
  if (auth.mode === 'local_gh') {
    return undefined;
  }
  const env: Record<string, string | undefined> = {};
  for (const key of PASSTHROUGH_ENV_KEYS) {
    if (baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }
  // Pin GH_CONFIG_DIR to an isolated non-existent path so `gh` never falls back
  // to the host operator's ~/.config/gh/hosts.yml in remote multi-tenant mode.
  env['GH_CONFIG_DIR'] = ISOLATED_GH_CONFIG_DIR;
  env['GH_TOKEN'] = auth.token;
  if (auth.host) {
    env['GH_HOST'] = auth.host;
    if (auth.host !== 'github.com') {
      env['GH_ENTERPRISE_TOKEN'] = auth.token;
    }
  }
  return env;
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
  const gitRoot = findGitRoot(cwd) ?? undefined;
  const env = buildManagedGitHubEnv(auth);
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
    const result = await fetchGitHubPullRequests(cwd, env, {
      state,
      ...(author !== undefined ? { author } : {}),
      ...(search !== undefined ? { search } : {}),
      limit,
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
    const result = await fetchPullRequestByReference(cwd, reference, env);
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
    const result = await fetchGitHubPullRequestFiles(cwd, prNumber, env);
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
    const [viewsMap, activitiesMap] = await Promise.all([
      fetchGitHubPullRequestViewsBatch(urls, cwd, env),
      fetchGitHubPullRequestCommentActivitiesBatch(urls, cwd, env),
    ]);
    await directories.verify();
    const observedAt = new Date().toISOString();
    const results: Array<Record<string, unknown>> = [];
    for (const url of urls) {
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
