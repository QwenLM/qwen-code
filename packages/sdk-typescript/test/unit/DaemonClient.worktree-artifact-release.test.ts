/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient, DaemonHttpError } from '../../src/daemon/index.js';
import type {
  DaemonGitWorktreeArtifactReleasePreviewResult,
  DaemonGitWorktreeArtifactReleaseResult,
} from '../../src/index.js';

const previewPayload: DaemonGitWorktreeArtifactReleasePreviewResult = {
  v: 1,
  path: '/repo/.qwen/worktrees/feature',
  planId: 'release-plan-1',
  releasableBytes: 8192,
  paths: ['dist', 'packages/app/dist'],
  skipped: [{ path: 'node_modules', reason: 'not_ignored' }],
  blocked: false,
  beforeBytes: 12288,
  afterBytes: 4096,
};

const executePayload: DaemonGitWorktreeArtifactReleaseResult = {
  ...previewPayload,
  planId: 'release-plan-1',
  releasedBytes: 8192,
};

describe('DaemonClient worktree artifact release contract', () => {
  it('posts preview and execute requests to the selected workspace', async () => {
    const calls: Array<{
      url: string;
      method: string | undefined;
      body: unknown;
    }> = [];
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        });
        return Response.json(
          url.endsWith('/preview') ? previewPayload : executePayload,
        );
      },
    }).workspaceByCwd('/repo/linked tree');

    await expect(
      client.workspaceGitWorktreeArtifactReleasePreview(previewPayload.path),
    ).resolves.toEqual(previewPayload);
    await expect(
      client.workspaceGitWorktreeArtifactRelease(
        executePayload.path,
        executePayload.planId,
      ),
    ).resolves.toEqual(executePayload);

    expect(calls).toEqual([
      {
        url: 'http://daemon/workspaces/%2Frepo%2Flinked%20tree/git/worktrees/artifacts/release/preview',
        method: 'POST',
        body: { path: previewPayload.path },
      },
      {
        url: 'http://daemon/workspaces/%2Frepo%2Flinked%20tree/git/worktrees/artifacts/release',
        method: 'POST',
        body: { path: executePayload.path, planId: executePayload.planId },
      },
    ]);
  });

  it('preserves blocked preview fields through the response type', async () => {
    const blockedPayload: DaemonGitWorktreeArtifactReleasePreviewResult = {
      ...previewPayload,
      planId: 'blocked-plan',
      blocked: true,
      blockReason: 'active_session',
      paths: [],
      skipped: [{ path: 'dist', reason: 'tracked' }],
      releasableBytes: 0,
      afterBytes: previewPayload.beforeBytes,
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async () => Response.json(blockedPayload),
    }).workspaceByCwd('/repo');

    await expect(
      client.workspaceGitWorktreeArtifactReleasePreview(blockedPayload.path),
    ).resolves.toEqual(blockedPayload);
  });

  it('preserves execute conflict status and body', async () => {
    const body = {
      code: 'stale_plan',
      error: 'The release plan is stale.',
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async () => Response.json(body, { status: 409 }),
    }).workspaceByCwd('/repo');

    await expect(
      client.workspaceGitWorktreeArtifactRelease('/repo/tree', 'stale-plan'),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DaemonHttpError &&
        error.status === 409 &&
        JSON.stringify(error.body) === JSON.stringify(body),
    );
  });

  it('surfaces route-not-found errors from older daemons unchanged', async () => {
    const body = { error: 'Not Found' };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async () => Response.json(body, { status: 404 }),
    }).workspaceByCwd('/repo');

    await expect(
      client.workspaceGitWorktreeArtifactReleasePreview('/repo/tree'),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DaemonHttpError &&
        error.status === 404 &&
        JSON.stringify(error.body) === JSON.stringify(body),
    );
    await expect(
      client.workspaceGitWorktreeArtifactRelease('/repo/tree', 'plan-1'),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DaemonHttpError &&
        error.status === 404 &&
        JSON.stringify(error.body) === JSON.stringify(body),
    );
  });
});
