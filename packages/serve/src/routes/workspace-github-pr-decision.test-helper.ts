/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import express from 'express';
import { vi } from 'vitest';
import type { GitHubPullRequestDecision } from '@qwen-code/qwen-code-core/utils/github-pr-decision.js';
import type {
  FetchGitHubPullRequestDiscussionResult,
  GitHubPullRequestDiscussion,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';

export const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

export function newApp(): express.Express {
  const app = express();
  app.use(express.json());
  return app;
}

export function createRuntimeWithDirs(
  rootDir: string,
  name: string,
  primary: boolean,
  trusted: boolean,
  generationClosed = false,
): WorkspaceRuntime {
  const workspaceCwd = path.join(rootDir, name, 'repo');
  const runtimeBaseDir = path.join(rootDir, name, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(runtimeBaseDir, { recursive: true });
  const bridge = {
    markSessionCatalogChanged: vi.fn(),
    publishWorkspaceEvent: vi.fn(),
    listWorkspaceSessions: () => [],
  } as unknown as AcpSessionBridge;
  const generationGuard = createWorkspaceGenerationGuard();
  if (generationClosed) generationGuard.close();
  return {
    workspaceId: name,
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary,
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { PATH: process.env['PATH'], CUSTOM_WS: name },
    },
    bridge,
    generationGuard,
  } as unknown as WorkspaceRuntime;
}

export function sampleDiscussion(
  input: string | Partial<GitHubPullRequestDiscussion> = {},
): Extract<FetchGitHubPullRequestDiscussionResult, { kind: 'ok' }> {
  const commentBody = typeof input === 'string' ? input : 'First comment';
  return {
    kind: 'ok',
    discussion: {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      title: 'Initial title',
      author: 'octocat',
      body: 'Body',
      commentsHasMore: false,
      commentsTotalCount: 1,
      reviewThreads: [],
      comments: [
        {
          id: 'IC_1',
          kind: 'issue_comment',
          author: 'octocat',
          authorAssociation: 'MEMBER',
          body: commentBody,
          bodyTruncated: false,
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-20T00:00:00Z',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
        },
      ],
      ...(typeof input === 'string' ? {} : input),
    },
  };
}

export function sampleDecision(
  overrides: Partial<GitHubPullRequestDecision> = {},
): GitHubPullRequestDecision {
  return {
    viewerPermission: 'write',
    viewerLogin: 'wenshao',
    viewerCanMergeAsAdmin: false,
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    title: 'Add PR decision console',
    state: 'open',
    isDraft: false,
    author: 'octocat',
    headSha: 'a'.repeat(40),
    headRefName: 'feat/pr-decision',
    baseRefName: 'main',
    isCrossRepository: false,
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
    labels: [{ name: 'enhancement', color: '0e8a16' }],
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    checks: {
      items: [],
      overall: 'passing',
      passingCount: 0,
      failingCount: 0,
      pendingCount: 0,
      skippedCount: 0,
      totalCount: 0,
    },
    reviewDecision: 'review_required',
    approvedBy: [],
    approvedByTotal: 0,
    blockingReviews: [],
    unresolvedReviewThreads: 0,
    recentComments: [],
    ...overrides,
  };
}

export function okDecision(overrides: Partial<GitHubPullRequestDecision> = {}) {
  return {
    kind: 'ok' as const,
    decision: sampleDecision(overrides),
  };
}

export const samplePullRequest = {
  number: 42,
  title: 'PR v1',
  url: 'https://github.com/o/r/pull/42',
  author: 'octocat',
  headRefName: 'feat/v1',
  state: 'open' as const,
  reviewDecision: 'approved' as const,
  checks: 'passing' as const,
  updatedAt: 1_800_000_000,
};

export function makeRuntime(
  workspaceCwd: string,
  options: {
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
    workspaceId?: string;
    primary?: boolean;
    trusted?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): WorkspaceRuntime {
  return {
    workspaceId: options.workspaceId ?? 'primary',
    workspaceCwd,
    primary: options.primary ?? true,
    trusted: options.trusted ?? true,
    generationGuard: options.generationGuard,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      ...(options.env !== undefined ? { effectiveEnv: options.env } : {}),
    },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}
