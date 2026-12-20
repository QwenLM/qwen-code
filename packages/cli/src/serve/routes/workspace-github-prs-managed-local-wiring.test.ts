/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchGitHubPullRequests,
  type GitHubPullRequest,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import {
  defaultPrWatchUiDir,
  writePrWatchState,
} from '../server/pr-watch-store.js';
import { createServeApp } from '../server.js';
import type { ServeOptions } from '../types.js';

vi.mock('@qwen-code/qwen-code-core/utils/github-prs.js', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
  >('@qwen-code/qwen-code-core/utils/github-prs.js');
  return {
    ...actual,
    fetchGitHubPullRequests: vi.fn(),
  };
});

const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const HEAD_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const TOKEN = 'managed-local-prs-token';
const tempDirs: string[] = [];

afterEach(async () => {
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBridge(): AcpSessionBridge {
  return {
    isChannelLive: vi.fn(() => false),
    knownClientIds: vi.fn(() => new Set<string>()),
    queryWorkspaceStatus: vi.fn(),
    invokeWorkspaceCommand: vi.fn(),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 0,
      failed: 0,
    })),
    publishWorkspaceEvent: vi.fn(),
    shutdown: vi.fn(async () => {}),
  } as unknown as AcpSessionBridge;
}

describe('createServeApp managed-local GitHub PR enrichment wiring', () => {
  it('passes managed-local scoped prWatchUiDirOptions so unbound PR rows enrich from the scoped watch-ui dir', async () => {
    const workspaceDir = makeTempDir('managed-prs-ws-');
    const dataDirectory = makeTempDir('managed-prs-data-');
    const scopedDir = defaultPrWatchUiDir(workspaceDir, {
      baseDir: dataDirectory,
      scopeKey: 'managed-local',
    });
    await writePrWatchState(
      scopedDir,
      { host: 'github.com', repo: 'o/r', number: 603 },
      {
        pr: { host: 'github.com', repo: 'o/r', number: 603 },
        observedAt: '2026-12-20T00:05:00.000Z',
        commentsObservedAt: '2026-12-20T00:05:00.000Z',
        headSha: HEAD_A,
        unresolvedReviewThreads: 2,
        verification: {
          status: 'failed',
          reason: 'findings',
          headSha: HEAD_A.slice(0, 7),
          updatedAt: '2026-12-20T00:05:00.000Z',
        },
      },
    );
    const pr: GitHubPullRequest = {
      number: 603,
      title: 'Managed-local unbound PR',
      url: 'https://github.com/o/r/pull/603',
      author: 'alice',
      headRefName: 'feat/managed-unbound',
      baseRefName: 'main',
      headSha: HEAD_A,
      mergeable: 'mergeable',
      state: 'open',
      reviewDecision: 'approved',
      checks: 'passing',
      updatedAt: 1_700_000_000,
    };
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr],
    });

    const opts: ServeOptions = {
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      token: TOKEN,
      requireAuth: true,
    };
    const workspaceId = hashDaemonWorkspace(workspaceDir);
    const app = createServeApp(opts, undefined, {
      boundWorkspace: workspaceDir,
      bridge: makeBridge(),
      primaryWorkspaceTrusted: true,
      managedLocalWeb: {
        javaUrl: 'http://127.0.0.1:1',
        signingKey: '0123456789abcdef0123456789abcdef',
        tenantId: 'tenant-1',
        actorId: 'actor-1',
        productScope: 'scope-1',
        agentId: 'agent-1',
        dataDirectory,
      },
    } as never);
    try {
      const res = await request(app)
        .get(`/workspaces/${encodeURIComponent(workspaceId)}/github/prs`)
        .set('Host', '127.0.0.1:4170')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(res.status).toBe(200);
      expect(res.body.pullRequests[0]).toMatchObject({
        number: 603,
        unresolvedReviewThreads: 2,
        verification: expect.objectContaining({
          status: 'failed',
          reason: 'findings',
        }),
      });
    } finally {
      await getServeAppLifecycle(app).close();
    }
  });
});
