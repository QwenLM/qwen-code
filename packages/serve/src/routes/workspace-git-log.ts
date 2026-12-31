/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import {
  fetchGitLog,
  fetchGitCommitDetail,
  MAX_LOG_LIMIT,
  DEFAULT_LOG_LIMIT,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import type { GitLogResult, GitCommitDetail } from '@qwen-code/qwen-code-core';
import type { SendBridgeError } from '../server/error-response.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveSessionManagedGitCwdForRoute,
  resolveTrustedRuntime,
} from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';

const MAX_SEARCH_CHARS = 200;
// Bound the exclusion list at the transport: an unbounded ref count would
// spawn git with an unbounded `--not` argv (a client could exhaust argv space
// or fan out probes). The hook sends bound PR heads plus two base-branch refs,
// far below this ceiling.
const MAX_EXCLUDE_REFS = 256;

function buildLogList(
  workspaceCwd: string,
  result: GitLogResult | null,
): Record<string, unknown> {
  if (!result) {
    return {
      v: 1,
      workspaceCwd,
      available: false,
      entries: [],
      hasMore: false,
    };
  }
  return {
    v: 1,
    workspaceCwd,
    available: true,
    entries: result.entries.map((e) => ({
      sha: e.sha,
      shortSha: e.shortSha,
      authorName: e.authorName,
      authorEmail: e.authorEmail,
      authorDate: e.authorDate,
      subject: e.subject,
      ...(e.refs ? { refs: e.refs } : {}),
      parents: e.parents,
    })),
    hasMore: result.hasMore,
  };
}

function buildCommitDetail(
  workspaceCwd: string,
  result: GitCommitDetail | null,
): Record<string, unknown> {
  if (!result) {
    return { v: 1, workspaceCwd, available: false };
  }
  return {
    v: 1,
    workspaceCwd,
    available: true,
    sha: result.sha,
    shortSha: result.shortSha,
    authorName: result.authorName,
    authorEmail: result.authorEmail,
    authorDate: result.authorDate,
    subject: result.subject,
    body: result.body,
    ...(result.refs ? { refs: result.refs } : {}),
    parents: result.parents,
    files: result.files.map((f) => ({
      path: f.path,
      added: f.added,
      removed: f.removed,
      isBinary: f.isBinary,
    })),
    filesCount: result.filesCount,
    linesAdded: result.linesAdded,
    linesRemoved: result.linesRemoved,
    hiddenCount: result.hiddenCount,
  };
}

function parsePagination(req: Request): { limit: number; skip: number } {
  const rawLimit = req.query['limit'];
  const rawSkip = req.query['skip'];
  const parsedLimit =
    typeof rawLimit === 'string' ? parseInt(rawLimit, 10) : NaN;
  const parsedSkip = typeof rawSkip === 'string' ? parseInt(rawSkip, 10) : NaN;
  const limit = Math.min(
    Math.max(Number.isNaN(parsedLimit) ? DEFAULT_LOG_LIMIT : parsedLimit, 1),
    MAX_LOG_LIMIT,
  );
  const skip = Math.max(Number.isNaN(parsedSkip) ? 0 : parsedSkip, 0);
  return { limit, skip };
}

async function handleLogList(
  req: Request,
  res: Response,
  workspaceCwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
): Promise<void> {
  try {
    applyReadHeaders(res);
    const { limit, skip } = parsePagination(req);
    const rawRange = req.query['range'];
    const range =
      typeof rawRange === 'string' && rawRange.trim()
        ? rawRange.trim()
        : undefined;
    const rawSearch = req.query['search'];
    const search =
      typeof rawSearch === 'string' && rawSearch.trim()
        ? rawSearch.trim().slice(0, MAX_SEARCH_CHARS)
        : undefined;
    const rawExclude = req.query['exclude'];
    let excludeRefs: string[] | undefined;
    if (rawExclude !== undefined) {
      // Fail closed: a repeated key (an array) or an empty value must not
      // silently drop the exclusion and run the walk unfiltered, re-listing
      // the very commits the exclusion exists to remove. Absent stays unset.
      if (typeof rawExclude !== 'string' || !rawExclude.trim()) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'exclude must be a non-empty comma-separated ref list',
          status: 400,
        });
        return;
      }
      excludeRefs = rawExclude
        .split(',')
        .map((ref) => ref.trim())
        .filter((ref) => ref.length > 0);
      // A separator-only value (`,,,`) filters to nothing; treating that as
      // "no exclusion" would run the walk unfiltered, so refuse it too.
      if (excludeRefs.length === 0) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'exclude must be a non-empty comma-separated ref list',
          status: 400,
        });
        return;
      }
      if (excludeRefs.length > MAX_EXCLUDE_REFS) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: `exclude accepts at most ${MAX_EXCLUDE_REFS} refs`,
          status: 400,
        });
        return;
      }
    }
    const result = await fetchGitLog(workspaceCwd, {
      limit,
      skip,
      range,
      all: req.query['all'] === '1',
      search,
      excludeRefs,
    });
    res.status(200).json(buildLogList(workspaceCwd, result));
  } catch (err) {
    sendBridgeError(res, err, { route });
  }
}

async function handleCommitDetail(
  req: Request,
  res: Response,
  workspaceCwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
): Promise<void> {
  const sha = req.query['sha'];
  if (
    typeof sha !== 'string' ||
    sha.length === 0 ||
    !/^[0-9a-f]{7,40}$/i.test(sha)
  ) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: 'sha query parameter is required',
      status: 400,
    });
    return;
  }
  try {
    applyReadHeaders(res);
    const result = await fetchGitCommitDetail(workspaceCwd, sha);
    res.status(200).json(buildCommitDetail(workspaceCwd, result));
  } catch (err) {
    sendBridgeError(res, err, { route });
  }
}

export function registerWorkspaceGitLogRoutes(
  app: Application,
  deps: { boundWorkspace: string; sendBridgeError: SendBridgeError },
): void {
  app.get('/workspace/git/log', (req, res) => {
    void handleLogList(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'GET /workspace/git/log',
    );
  });
  app.get('/workspace/git/log/commit', (req, res) => {
    void handleCommitDetail(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'GET /workspace/git/log/commit',
    );
  });
}

export function registerWorkspaceQualifiedGitLogRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
  },
): void {
  app.get('/workspaces/:workspace/git/log', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/log';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (cwd === undefined) return;
    void handleLogList(req, res, cwd, deps.sendBridgeError, route);
  });
  app.get('/workspaces/:workspace/git/log/commit', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/log/commit';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (cwd === undefined) return;
    void handleCommitDetail(req, res, cwd, deps.sendBridgeError, route);
  });
}
