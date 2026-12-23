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
  '@qwen-code/qwen-code-core/utils/github-pr-file-diff.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-pr-file-diff.js')
      >();
    return {
      ...actual,
      resolveWorkspacePullRequestHead: vi.fn(),
      fetchGitHubPullRequestFilesPage: vi.fn(),
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-decision.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-pr-decision.js')
      >();
    return {
      ...actual,
      fetchWorkspaceGitHubPullRequestDecision: vi.fn(),
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
      >();
    return {
      ...actual,
      createGitHubPullRequest: vi.fn(),
    };
  },
);

import { fetchWorkspaceGitHubPullRequestDecision } from '@qwen-code/qwen-code-core/utils/github-pr-decision.js';
import {
  fetchGitHubPullRequestFilesPage,
  resolveWorkspacePullRequestHead,
} from '@qwen-code/qwen-code-core/utils/github-pr-file-diff.js';
import { createGitHubPullRequest } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceGitHubPrRoutesBundle } from './workspace-github-pr-bundle.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
const HEAD_A = 'a'.repeat(40);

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

let tempRoot: string;

beforeEach(() => {
  vi.clearAllMocks();
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pr-bundle-diff-'));
  vi.mocked(resolveWorkspacePullRequestHead).mockResolvedValue({
    kind: 'ok',
    number: 42,
    url: PR_URL,
    host: 'github.com',
    headSha: HEAD_A,
  });
  vi.mocked(fetchGitHubPullRequestFilesPage).mockResolvedValue({
    kind: 'ok',
    page: {
      page: 1,
      hasMore: false,
      observedBlobHeadSha: HEAD_A,
      files: [
        {
          path: 'src/app.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1 @@\n+x',
          blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_A}/src%2Fapp.ts`,
        },
      ],
    },
  });
  vi.mocked(fetchWorkspaceGitHubPullRequestDecision).mockResolvedValue({
    kind: 'error',
    reason: 'failed',
    message: 'stub decision failure',
  });
  vi.mocked(createGitHubPullRequest).mockResolvedValue({
    kind: 'ok',
    url: 'https://github.com/QwenLM/qwen-code/pull/99',
    number: 99,
  });
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('PR route bundle file-diff cache invalidation wiring', () => {
  it('invalidates the file-diff cache on decision refresh and successful PR creation', async () => {
    const primary = makeRuntime(tempRoot);
    const app = express();
    app.use(express.json());
    registerWorkspaceGitHubPrRoutesBundle(app, {
      workspaceRegistry: createWorkspaceRegistry([primary]),
      sendBridgeError,
      mutate: () => (_req, _res, next) => next(),
    });

    const loadDiff = () =>
      request(app).get(
        `/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=${HEAD_A}`,
      );

    const first = await loadDiff();
    expect(first.status).toBe(200);
    expect(fetchGitHubPullRequestFilesPage).toHaveBeenCalledTimes(1);
    expect(resolveWorkspacePullRequestHead).toHaveBeenCalledTimes(1);

    // One cached read should hit without upstream calls.
    const cached = await loadDiff();
    expect(cached.status).toBe(200);
    expect(fetchGitHubPullRequestFilesPage).toHaveBeenCalledTimes(1);

    // Decision refresh must invalidate the bundle's file-diff cache.
    const refresh = await request(app).get(
      '/workspaces/primary/github/prs/42/decision?refresh=1',
    );
    expect(refresh.status).toBe(502);
    expect(fetchWorkspaceGitHubPullRequestDecision).toHaveBeenCalledTimes(1);
    const afterDecisionRefresh = await loadDiff();
    expect(afterDecisionRefresh.status).toBe(200);
    expect(fetchGitHubPullRequestFilesPage).toHaveBeenCalledTimes(2);
    expect(resolveWorkspacePullRequestHead).toHaveBeenCalledTimes(2);

    // A successful PR creation invalidates via invalidatePrsCache.
    const created = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'New PR' });
    expect(created.status).toBe(201);
    expect(createGitHubPullRequest).toHaveBeenCalledTimes(1);
    const afterCreate = await loadDiff();
    expect(afterCreate.status).toBe(200);
    expect(fetchGitHubPullRequestFilesPage).toHaveBeenCalledTimes(3);
    expect(resolveWorkspacePullRequestHead).toHaveBeenCalledTimes(3);
  });
});
