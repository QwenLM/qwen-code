/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
  type DaemonGitWorktreeHibernatePreviewResult as DaemonEntryHibernatePreviewResult,
} from '../../src/daemon/index.js';
import type {
  DaemonGitWorktreeHibernateBuildOutputs,
  DaemonGitWorktreeHibernateDependencies,
  DaemonGitWorktreeHibernateDependencyRootKind,
  DaemonGitWorktreeHibernatePreviewResult,
  DaemonGitWorktreeHibernateRestoreRequirements,
  DaemonGitWorktreeHibernateSnapshot,
} from '../../src/index.js';

const rootKind: DaemonGitWorktreeHibernateDependencyRootKind = 'directory';

const eligiblePayload: DaemonGitWorktreeHibernatePreviewResult = {
  v: 1,
  path: '/repo/.qwen/worktrees/feature',
  eligible: true,
  reasons: [],
  dependencies: {
    present: true,
    rootKind,
    packageManagerDeclared: 'pnpm@11.24.0',
    packageManagerInstalled: 'pnpm@11.24.0',
    lockfileMatchesInstalled: true,
    estimatedBytes: 16_384,
  } satisfies DaemonGitWorktreeHibernateDependencies,
  buildOutputs: {
    estimatedBytes: 4_096,
  } satisfies DaemonGitWorktreeHibernateBuildOutputs,
  snapshot: {
    required: false,
    dirty: false,
    eligible: true,
    estimatedSourceBytes: 0,
  } satisfies DaemonGitWorktreeHibernateSnapshot,
  restoreRequirements: {
    commands: ['corepack pnpm install --frozen-lockfile'],
    packageManager: 'pnpm@11.24.0',
    lockfileDigest: 'sha256:abc123',
    nodeVersion: '22',
    estimatedRestoreFreeBytes: 20_480,
  } satisfies DaemonGitWorktreeHibernateRestoreRequirements,
};

describe('DaemonClient worktree hibernate preview contract (H1)', () => {
  it('posts path to the selected workspace hibernate preview endpoint', async () => {
    const calls: Array<{
      url: string;
      method: string | undefined;
      body: unknown;
    }> = [];
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        });
        return Response.json(eligiblePayload);
      },
    }).workspaceByCwd('/repo/linked tree');

    const result: DaemonEntryHibernatePreviewResult =
      await client.workspaceGitWorktreeHibernatePreview(eligiblePayload.path);

    expect(result).toEqual(eligiblePayload);
    expect(calls).toEqual([
      {
        url: 'http://daemon/workspaces/%2Frepo%2Flinked%20tree/git/worktrees/hibernate/preview',
        method: 'POST',
        body: { path: eligiblePayload.path },
      },
    ]);
  });

  it('preserves blocked diagnostic fields and null byte estimates', async () => {
    const blockedPayload: DaemonGitWorktreeHibernatePreviewResult = {
      v: 1,
      path: '/repo/.qwen/worktrees/blocked',
      eligible: false,
      reasons: ['lockfile_mismatch', 'inventory_budget_exhausted'],
      dependencies: {
        present: true,
        rootKind: 'directory',
        packageManagerDeclared: 'pnpm@11.24.0',
        packageManagerInstalled: 'pnpm@11.24.0',
        lockfileMatchesInstalled: false,
        estimatedBytes: null,
      },
      buildOutputs: {
        estimatedBytes: null,
      },
      snapshot: {
        required: true,
        dirty: true,
        eligible: false,
        estimatedSourceBytes: null,
      },
      restoreRequirements: {
        commands: ['corepack pnpm install --frozen-lockfile'],
        packageManager: 'pnpm@11.24.0',
        estimatedRestoreFreeBytes: null,
      },
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async () => Response.json(blockedPayload),
    }).workspaceByCwd('/repo');

    await expect(
      client.workspaceGitWorktreeHibernatePreview(blockedPayload.path),
    ).resolves.toEqual(blockedPayload);
  });

  it('surfaces route-not-found errors from older daemons unchanged', async () => {
    const body = { error: 'Not Found' };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async () => Response.json(body, { status: 404 }),
    }).workspaceByCwd('/repo');

    await expect(
      client.workspaceGitWorktreeHibernatePreview('/repo/tree'),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DaemonHttpError &&
        error.status === 404 &&
        JSON.stringify(error.body) === JSON.stringify(body),
    );
  });
});
