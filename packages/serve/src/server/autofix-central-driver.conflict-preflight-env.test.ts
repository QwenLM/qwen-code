/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { PrWatchState } from './pr-watch-store.js';

const mocks = vi.hoisted(() => ({
  fetchGitRemotes: vi.fn(),
  preflightMergeConflicts: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/utils/git-remotes.js', () => ({
  fetchGitRemotes: mocks.fetchGitRemotes,
}));

vi.mock('@qwen-code/qwen-code-core/utils/git-conflict-preflight.js', () => ({
  preflightMergeConflicts: mocks.preflightMergeConflicts,
}));

import { AutofixCentralDriver } from './autofix-central-driver.js';

describe('AutofixCentralDriver merge_conflict preflight env propagation', () => {
  it('passes the runtime effective env to remote lookup and conflict preflight', async () => {
    const effectiveEnv: NodeJS.ProcessEnv = {
      PATH: '/runtime/bin',
      GIT_SSH_COMMAND: 'ssh -F /runtime/ssh-config',
    };
    const headSha = 'b'.repeat(40);
    mocks.fetchGitRemotes.mockResolvedValue([
      {
        name: 'origin',
        fetchUrl: 'https://github.com/QwenLM/qwen-code.git',
      },
    ]);
    mocks.preflightMergeConflicts.mockResolvedValue({
      status: 'conflicting',
      baseRef: 'origin/main',
      baseSha: '1'.repeat(40),
      headRef: 'feat/conflict-branch',
      headSha,
      behindCount: 7,
      aheadCount: 1,
      conflictedFiles: ['shared.ts'],
      totalConflictedFiles: 1,
      truncated: false,
      isShallow: false,
    });
    const delivered: string[] = [];
    const runtime = {
      workspaceId: 'ws-1',
      workspaceCwd: '/ws/repo',
      primary: true,
      trusted: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv,
      },
    } as unknown as WorkspaceRuntime;
    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime }),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: async ({ promptText }) => {
        delivered.push(promptText);
        return { deduplicated: false };
      },
    });

    try {
      const state: PrWatchState = {
        pr: { host: 'github.com', repo: 'QwenLM/qwen-code', number: 21894 },
        state: 'open',
        headSha,
        headRefName: 'feat/conflict-branch',
        baseRefName: 'main',
        mergeable: 'conflicting',
        observedAt: '2026-12-22T07:05:00.000Z',
        pending: [],
        delivered: [],
      };

      await driver.handlePrWatchState({
        state,
        recipient: {
          sessionId: 'sess-1',
          workspaceCwd: '/ws/repo',
          url: 'https://github.com/QwenLM/qwen-code/pull/21894',
        },
        pending: [
          {
            key: 'merge_conflict:bbbb',
            type: 'merge_conflict',
            summary: 'PR has merge conflicts',
            detectedAt: '2026-12-22T07:05:00.000Z',
            headSha,
          },
        ],
      });

      await vi.waitFor(() => {
        expect(delivered).toHaveLength(1);
      });
      expect(mocks.fetchGitRemotes).toHaveBeenCalledWith(
        '/ws/repo',
        effectiveEnv,
      );
      expect(mocks.preflightMergeConflicts).toHaveBeenCalledWith('/ws/repo', {
        baseRef: 'refs/remotes/origin/main',
        timeoutMs: 5_000,
        env: effectiveEnv,
      });
      expect(delivered[0]).toContain('shared.ts');
      expect(delivered[0]).toContain('7');
      expect(delivered[0]).toContain('origin/main');
    } finally {
      driver.dispose();
    }
  });
});
