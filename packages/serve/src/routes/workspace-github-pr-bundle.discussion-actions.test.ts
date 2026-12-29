/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js')
      >();
    return {
      ...actual,
      resolveWorkspacePullRequestUrl: vi.fn(),
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-discussion-actions.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-pr-discussion-actions.js')
      >();
    return {
      ...actual,
      replyToGitHubPullRequestReviewThread: vi.fn(),
      setGitHubPullRequestReviewThreadResolution: vi.fn(),
      setGitHubPullRequestReaction: vi.fn(),
    };
  },
);

import { resolveWorkspacePullRequestUrl } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import {
  replyToGitHubPullRequestReviewThread,
  setGitHubPullRequestReaction,
  setGitHubPullRequestReviewThreadResolution,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion-actions.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceGitHubPrRoutesBundle } from './workspace-github-pr-bundle.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';

function makeRuntime(root: string): WorkspaceRuntime {
  const workspaceCwd = path.join(root, 'repo');
  const sessionRuntimeBaseDir = path.join(root, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(sessionRuntimeBaseDir, { recursive: true });
  return {
    workspaceId: 'primary',
    workspaceCwd,
    sessionRuntimeBaseDir,
    primary: true,
    trusted: true,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { PATH: process.env['PATH'], CUSTOM_WS: 'primary' },
    },
    bridge: {
      markSessionCatalogChanged: vi.fn(),
    } as unknown as AcpSessionBridge,
    generationGuard: createWorkspaceGenerationGuard(),
  } as unknown as WorkspaceRuntime;
}

describe('PR route bundle S4 discussion-actions registration', () => {
  let tempRoot: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pr-bundle-s4-'));
    vi.mocked(resolveWorkspacePullRequestUrl).mockResolvedValue({
      kind: 'ok',
      number: 42,
      url: PR_URL,
      state: 'open',
      host: 'github.com',
    });
    vi.mocked(replyToGitHubPullRequestReviewThread).mockResolvedValue({
      kind: 'ok',
      threadId: 'PRRT_1',
      comment: {
        id: 'PRRC_new',
        author: 'wenshao',
        createdAt: '2026-12-24T01:00:00Z',
        body: 'Fixed',
        url: `${PR_URL}#discussion_r100`,
      },
    });
    vi.mocked(setGitHubPullRequestReviewThreadResolution).mockResolvedValue({
      kind: 'ok',
      thread: {
        id: 'PRRT_1',
        isResolved: true,
        viewerCanResolve: false,
        viewerCanUnresolve: true,
      },
    });
    vi.mocked(setGitHubPullRequestReaction).mockResolvedValue({
      kind: 'ok',
      subjectId: 'IC_1',
      content: 'THUMBS_UP',
      viewerHasReacted: true,
      reactionGroups: [
        { content: 'THUMBS_UP', count: 1, viewerHasReacted: true },
      ],
    });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('wires all three S4 write routes through the production PR bundle', async () => {
    const primary = makeRuntime(tempRoot);
    const app = express();
    app.use(express.json());
    registerWorkspaceGitHubPrRoutesBundle(app, {
      workspaceRegistry: createWorkspaceRegistry([primary]),
      sendBridgeError,
      mutate: () => (_req, _res, next) => next(),
    });

    const replyRes = await request(app)
      .post('/workspaces/primary/github/prs/42/review-threads/PRRT_1/replies')
      .send({ body: 'Fixed' });
    expect(replyRes.status).toBe(201);
    expect(replyRes.body).toMatchObject({
      v: 1,
      prNumber: 42,
      threadId: 'PRRT_1',
      comment: { id: 'PRRC_new', body: 'Fixed' },
    });
    expect(replyToGitHubPullRequestReviewThread).toHaveBeenCalledTimes(1);

    const resolutionRes = await request(app)
      .post(
        '/workspaces/primary/github/prs/42/review-threads/PRRT_1/resolution',
      )
      .send({ resolved: true });
    expect(resolutionRes.status).toBe(200);
    expect(resolutionRes.body).toMatchObject({
      v: 1,
      prNumber: 42,
      thread: { id: 'PRRT_1', isResolved: true },
    });
    expect(setGitHubPullRequestReviewThreadResolution).toHaveBeenCalledTimes(1);

    const reactionRes = await request(app)
      .post('/workspaces/primary/github/prs/42/reactions')
      .send({ subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' });
    expect(reactionRes.status).toBe(200);
    expect(reactionRes.body).toMatchObject({
      v: 1,
      prNumber: 42,
      subjectId: 'IC_1',
      content: 'THUMBS_UP',
      viewerHasReacted: true,
    });
    expect(setGitHubPullRequestReaction).toHaveBeenCalledTimes(1);
  });
});
