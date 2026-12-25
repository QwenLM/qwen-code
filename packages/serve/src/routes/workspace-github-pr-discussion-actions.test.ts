/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ReplyToGitHubPullRequestReviewThreadResult,
  SetGitHubPullRequestReactionResult,
  SetGitHubPullRequestReviewThreadResolutionResult,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion-actions.js';
import type { ResolveWorkspacePullRequestUrlResult } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspacePrDiscussionCache } from './workspace-github-pr-discussion.js';
import {
  WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY,
  registerWorkspaceGitHubPrDiscussionActionsRoutes,
  type WorkspaceGitHubPrDiscussionActionsRouteDeps,
} from './workspace-github-pr-discussion-actions.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';

function makeRuntime(
  root: string,
  name: string,
  primary: boolean,
  trusted: boolean,
  closed = false,
): WorkspaceRuntime {
  const workspaceCwd = path.join(root, name, 'repo');
  const sessionRuntimeBaseDir = path.join(root, name, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(sessionRuntimeBaseDir, { recursive: true });
  const generationGuard = createWorkspaceGenerationGuard();
  if (closed) generationGuard.close();
  return {
    workspaceId: name,
    workspaceCwd,
    sessionRuntimeBaseDir,
    primary,
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { PATH: process.env['PATH'], CUSTOM_WS: name },
    },
    bridge: {
      markSessionCatalogChanged: vi.fn(),
    } as unknown as AcpSessionBridge,
    generationGuard,
  } as unknown as WorkspaceRuntime;
}

describe('workspace-github-pr-discussion-actions routes', () => {
  let tmpRoot: string;
  let primary: WorkspaceRuntime;
  let secondary: WorkspaceRuntime;
  let untrusted: WorkspaceRuntime;
  let closedRt: WorkspaceRuntime;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pr-disc-actions-'));
    primary = makeRuntime(tmpRoot, 'primary', true, true);
    secondary = makeRuntime(tmpRoot, 'secondary', false, true);
    untrusted = makeRuntime(tmpRoot, 'untrusted', false, false);
    closedRt = makeRuntime(tmpRoot, 'closed', false, true, true);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function buildApp(
    overrides: Partial<WorkspaceGitHubPrDiscussionActionsRouteDeps> = {},
  ) {
    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([
      primary,
      secondary,
      untrusted,
      closedRt,
    ]);
    const mutate: (opts?: { strict?: boolean }) => RequestHandler =
      () => (_req, _res, next) =>
        next();
    const cache = createWorkspacePrDiscussionCache();
    const invalidateSpy = vi.spyOn(cache, 'invalidate');
    const onPrMutated = vi.fn();
    const resolvePullRequestUrl = vi.fn(
      async (): Promise<ResolveWorkspacePullRequestUrlResult> => ({
        kind: 'ok',
        number: 42,
        url: PR_URL,
        state: 'open',
        host: 'github.com',
      }),
    );
    const replyToReviewThread = vi.fn(
      async (): Promise<ReplyToGitHubPullRequestReviewThreadResult> => ({
        kind: 'ok',
        threadId: 'PRRT_1',
        comment: {
          id: 'PRRC_new',
          author: 'wenshao',
          createdAt: '2026-12-24T01:00:00Z',
          body: 'Fixed!',
          url: `${PR_URL}#discussion_r100`,
        },
      }),
    );
    const setReviewThreadResolution = vi.fn(
      async (
        _url,
        _cwd,
        opts,
      ): Promise<SetGitHubPullRequestReviewThreadResolutionResult> => ({
        kind: 'ok',
        thread: {
          id: opts.threadId,
          isResolved: opts.resolved,
          viewerCanResolve: !opts.resolved,
          viewerCanUnresolve: opts.resolved,
        },
      }),
    );
    const setReaction = vi.fn(
      async (
        _url,
        _cwd,
        opts,
      ): Promise<SetGitHubPullRequestReactionResult> => ({
        kind: 'ok',
        subjectId: opts.subjectId,
        content: opts.content,
        viewerHasReacted: opts.action === 'add',
        reactionGroups:
          opts.action === 'add'
            ? [{ content: opts.content, count: 1, viewerHasReacted: true }]
            : [],
      }),
    );
    const isAllowedHost = vi.fn(async (host: string) => host === 'github.com');

    registerWorkspaceGitHubPrDiscussionActionsRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      mutate,
      cache,
      resolvePullRequestUrl,
      replyToReviewThread,
      setReviewThreadResolution,
      setReaction,
      isAllowedHost,
      onPrMutated,
      ...overrides,
    });

    return {
      app,
      invalidateSpy,
      onPrMutated,
      resolvePullRequestUrl,
      replyToReviewThread,
      setReviewThreadResolution,
      setReaction,
      isAllowedHost,
    };
  }

  it('exports the expected capability name', () => {
    expect(WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY).toBe(
      'workspace_github_pr_discussion_actions',
    );
  });

  it('posts inline review-thread replies, resolves/unresolves threads, and toggles reactions with cache invalidation', async () => {
    const {
      app,
      invalidateSpy,
      onPrMutated,
      replyToReviewThread,
      setReviewThreadResolution,
      setReaction,
    } = buildApp();

    const replyRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(secondary.workspaceId)}/github/prs/42/review-threads/PRRT_1/replies?repo=QwenLM%2Fqwen-code`,
      )
      .send({ body: 'Fixed!' });
    expect(replyRes.status).toBe(201);
    expect(replyRes.body).toEqual({
      v: 1,
      workspaceCwd: secondary.workspaceCwd,
      prNumber: 42,
      threadId: 'PRRT_1',
      comment: {
        id: 'PRRC_new',
        author: 'wenshao',
        createdAt: '2026-12-24T01:00:00Z',
        body: 'Fixed!',
        url: `${PR_URL}#discussion_r100`,
      },
    });
    expect(replyToReviewThread).toHaveBeenCalledWith(
      PR_URL,
      secondary.workspaceCwd,
      expect.objectContaining({
        threadId: 'PRRT_1',
        body: 'Fixed!',
        env: secondary.env.effectiveEnv,
      }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith(secondary.workspaceCwd, 42);
    expect(onPrMutated).toHaveBeenCalledWith(secondary.workspaceCwd, 42);

    const resolveRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(secondary.workspaceId)}/github/prs/42/review-threads/PRRT_1/resolution`,
      )
      .send({ resolved: true });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.thread).toEqual({
      id: 'PRRT_1',
      isResolved: true,
      viewerCanResolve: false,
      viewerCanUnresolve: true,
    });
    expect(setReviewThreadResolution).toHaveBeenCalledTimes(1);
    expect(onPrMutated).toHaveBeenCalledTimes(2);

    const reactRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(secondary.workspaceId)}/github/prs/42/reactions`,
      )
      .send({ subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' });
    expect(reactRes.status).toBe(200);
    expect(reactRes.body).toEqual({
      v: 1,
      workspaceCwd: secondary.workspaceCwd,
      prNumber: 42,
      subjectId: 'IC_1',
      content: 'THUMBS_UP',
      viewerHasReacted: true,
      reactionGroups: [
        { content: 'THUMBS_UP', count: 1, viewerHasReacted: true },
      ],
    });
    expect(setReaction).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledTimes(3);
    // Reactions only invalidate discussion cache, not full decision/files caches.
    expect(onPrMutated).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid payloads, unknown keys, disallowed hosts, and untrusted/closed/unknown runtimes', async () => {
    const { app, replyToReviewThread, setReviewThreadResolution, setReaction } =
      buildApp();

    // Unknown key rejected
    const unknownKey = await request(app)
      .post('/workspaces/primary/github/prs/42/reactions')
      .send({
        subjectId: 'IC_1',
        content: 'THUMBS_UP',
        action: 'add',
        extra: true,
      });
    expect(unknownKey.status).toBe(400);

    // Invalid reaction content / action
    const badContent = await request(app)
      .post('/workspaces/primary/github/prs/42/reactions')
      .send({ subjectId: 'IC_1', content: 'FIRE', action: 'add' });
    expect(badContent.status).toBe(400);

    const badAction = await request(app)
      .post('/workspaces/primary/github/prs/42/reactions')
      .send({ subjectId: 'IC_1', content: 'THUMBS_UP', action: 'toggle' });
    expect(badAction.status).toBe(400);

    // Non-boolean resolved
    const badResolved = await request(app)
      .post(
        '/workspaces/primary/github/prs/42/review-threads/PRRT_1/resolution',
      )
      .send({ resolved: 'yes' });
    expect(badResolved.status).toBe(400);

    // Invalid threadId
    const badThread = await request(app)
      .post('/workspaces/primary/github/prs/42/review-threads/bad..id/replies')
      .send({ body: 'hi' });
    expect(badThread.status).toBe(400);

    // Disallowed host selector
    const badHost = await request(app)
      .post(
        '/workspaces/primary/github/prs/42/reactions?repo=evil.example.com%2Forg%2Frepo',
      )
      .send({ subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' });
    expect(badHost.status).toBe(400);

    // Untrusted / closed / unknown workspace runtimes never fall back to primary
    const untrustedRes = await request(app)
      .post('/workspaces/untrusted/github/prs/42/reactions')
      .send({ subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' });
    expect(untrustedRes.status).toBe(403);

    const closedRes = await request(app)
      .post('/workspaces/closed/github/prs/42/reactions')
      .send({ subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' });
    expect(closedRes.status).toBe(503);

    const unknownWs = await request(app)
      .post('/workspaces/missing-ws/github/prs/42/reactions')
      .send({ subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' });
    expect(unknownWs.status).toBe(400);

    expect(replyToReviewThread).not.toHaveBeenCalled();
    expect(setReviewThreadResolution).not.toHaveBeenCalled();
    expect(setReaction).not.toHaveBeenCalled();
  });

  it('returns 503 when the runtime generation closes during ownership verification before a reply mutation', async () => {
    const closingReply = vi.fn(
      async (
        _url: string,
        _cwd: string,
        opts: { assertGenerationOpen?: () => void },
      ) => {
        secondary.generationGuard?.close();
        opts.assertGenerationOpen?.();
        throw new Error('unreachable');
      },
    );
    const { app } = buildApp({ replyToReviewThread: closingReply });
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(secondary.workspaceId)}/github/prs/42/review-threads/PRRT_1/replies`,
      )
      .send({ body: 'Fixed!' });
    expect(res.status).toBe(503);
    expect(closingReply).toHaveBeenCalledTimes(1);
  });

  it('returns 503 when the runtime generation closes during ownership verification before a resolution mutation', async () => {
    const closingResolution = vi.fn(
      async (
        _url: string,
        _cwd: string,
        opts: { assertGenerationOpen?: () => void },
      ) => {
        secondary.generationGuard?.close();
        opts.assertGenerationOpen?.();
        throw new Error('unreachable');
      },
    );
    const { app } = buildApp({
      setReviewThreadResolution: closingResolution,
    });
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(secondary.workspaceId)}/github/prs/42/review-threads/PRRT_1/resolution`,
      )
      .send({ resolved: true });
    expect(res.status).toBe(503);
    expect(closingResolution).toHaveBeenCalledTimes(1);
  });

  it('returns 503 when the runtime generation closes during ownership verification before a reaction mutation', async () => {
    const closingReaction = vi.fn(
      async (
        _url: string,
        _cwd: string,
        opts: { assertGenerationOpen?: () => void },
      ) => {
        secondary.generationGuard?.close();
        opts.assertGenerationOpen?.();
        throw new Error('unreachable');
      },
    );
    const { app } = buildApp({ setReaction: closingReaction });
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(secondary.workspaceId)}/github/prs/42/reactions`,
      )
      .send({ subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' });
    expect(res.status).toBe(503);
    expect(closingReaction).toHaveBeenCalledTimes(1);
  });
});
