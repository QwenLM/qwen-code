/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  BATCH_PR_REFRESH_CONCURRENCY,
  executePrCloseout,
  probePrCloseoutPreview,
  runBatchPrRefresh,
  submitAttentionPermissionDecision,
} from './triage-actions';
import { buildPrTriageEntries } from './triage-model';

const WORKSPACES: DaemonWorkspaceCapability[] = [
  {
    id: 'ws-primary',
    cwd: '/repo/primary',
    displayName: 'Primary',
    primary: true,
    trusted: true,
  },
  {
    id: 'ws-second',
    cwd: '/repo/second',
    displayName: 'Second',
    primary: false,
    trusted: true,
  },
  {
    id: 'ws-untrusted',
    cwd: '/repo/untrusted',
    displayName: 'Untrusted',
    primary: false,
    trusted: false,
  },
];

const FULL_CAPABILITIES: DaemonCapabilities = {
  v: 1,
  version: '0.30.0',
  workspaceCwd: '/repo/primary',
  workspaces: WORKSPACES,
  features: [
    'session_permission_vote',
    'session_archive',
    'session_pr_refresh',
    'workspace_qualified_rest_core',
  ],
};

function makeMergedEntry(
  workspaceCwd: string,
  sessionId: string,
  prNumber: number,
  worktreePath?: string,
) {
  const [entry] = buildPrTriageEntries(
    [
      {
        sessionId,
        workspaceCwd,
        displayName: `Ship #${prNumber}`,
        prs: [
          {
            number: prNumber,
            url: `https://github.com/QwenLM/qwen-code/pull/${prNumber}`,
            state: 'merged',
          },
        ],
        ...(worktreePath
          ? { worktree: { path: worktreePath, branch: 'feat/x' } }
          : {}),
      },
    ],
    { workspaces: WORKSPACES },
  );
  return entry!;
}

describe('triage-actions permission voting', () => {
  it('routes permission vote via respondToSessionPermission when session_permission_vote is advertised', async () => {
    const respondToSessionPermission = vi.fn(async () => true);
    const respondToPermission = vi.fn(async () => true);
    const client = {
      respondToSessionPermission,
      respondToPermission,
    } as unknown as DaemonClient;

    const result = await submitAttentionPermissionDecision({
      client,
      capabilities: FULL_CAPABILITIES,
      sessionId: 'sess-b',
      requestId: 'req-9',
      response: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    });

    expect(result).toEqual({ accepted: true });
    expect(respondToSessionPermission).toHaveBeenCalledWith('sess-b', 'req-9', {
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
    expect(respondToPermission).not.toHaveBeenCalled();
  });

  it('falls back to legacy respondToPermission when session_permission_vote is absent', async () => {
    const respondToSessionPermission = vi.fn(async () => true);
    const respondToPermission = vi.fn(async () => false);
    const client = {
      respondToSessionPermission,
      respondToPermission,
    } as unknown as DaemonClient;

    const result = await submitAttentionPermissionDecision({
      client,
      capabilities: { ...FULL_CAPABILITIES, features: [] },
      sessionId: 'sess-a',
      requestId: 'req-1',
      response: { outcome: { outcome: 'cancelled' } },
    });

    expect(result).toEqual({ accepted: false });
    expect(respondToPermission).toHaveBeenCalledWith('req-1', {
      outcome: { outcome: 'cancelled' },
    });
    expect(respondToSessionPermission).not.toHaveBeenCalled();
  });
});

describe('triage-actions PR closeout safety & workspace isolation', () => {
  it('archives session and removes a clean linked worktree with force:false on the owning non-primary workspace', async () => {
    const wtPath = '/repo/second/.qwen/worktrees/feat-x';
    const archiveSessionsData = vi.fn(async () => ({
      archived: ['sess-2'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    }));
    const workspaceGitWorktrees = vi.fn(async () => ({
      v: 1 as const,
      available: true,
      worktrees: [
        {
          path: wtPath,
          branch: 'feat/x',
          detached: false,
          bare: false,
          isMain: false,
          isWorkspace: false,
        },
      ],
    }));
    const workspaceGitWorktreeStatus = vi.fn(async () => ({
      available: true,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    }));
    const workspaceGitRemoveWorktree = vi.fn(async () => ({
      removed: true as const,
      path: wtPath,
    }));
    const workspaceByCwd = vi.fn(() => ({
      archiveSessionsData,
      workspaceGitWorktrees,
      workspaceGitWorktreeStatus,
      workspaceGitRemoveWorktree,
    }));
    const primaryArchive = vi.fn();
    const client = {
      workspaceByCwd,
      archiveSessionsData: primaryArchive,
    } as unknown as DaemonClient;

    const entry = makeMergedEntry('/repo/second', 'sess-2', 501, wtPath);
    const preview = await probePrCloseoutPreview({
      client,
      capabilities: FULL_CAPABILITIES,
      workspaces: WORKSPACES,
      entry,
    });
    expect(preview.scopeBlocked).toBe(false);
    expect(preview.archive.state).toBe('ready');
    expect(preview.worktree).toEqual({
      state: 'removable_clean',
      path: wtPath,
      branch: 'feat/x',
    });

    const outcome = await executePrCloseout({
      client,
      capabilities: FULL_CAPABILITIES,
      entry,
      preview,
    });
    expect(outcome).toEqual({
      archive: { status: 'succeeded', code: 'archived' },
      worktree: {
        status: 'succeeded',
        code: 'worktree_removed',
        path: wtPath,
      },
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/repo/second');
    expect(archiveSessionsData).toHaveBeenCalledWith(['sess-2'], {
      requireIdle: true,
    });
    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(wtPath, {
      force: false,
    });
    expect(primaryArchive).not.toHaveBeenCalled();
  });

  it('strictly skips dirty worktree removal while still archiving the session', async () => {
    const wtPath = '/repo/primary/.qwen/worktrees/feat-dirty';
    const archiveSessionsData = vi.fn(async () => ({
      archived: ['sess-dirty'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    }));
    const workspaceGitWorktrees = vi.fn(async () => ({
      v: 1 as const,
      available: true,
      worktrees: [
        {
          path: wtPath,
          branch: 'feat/dirty',
          detached: false,
          bare: false,
          isMain: false,
          isWorkspace: false,
        },
      ],
    }));
    const workspaceGitWorktreeStatus = vi.fn(async () => ({
      available: true,
      staged: 0,
      unstaged: 3,
      untracked: 1,
      conflicted: 0,
    }));
    const workspaceGitRemoveWorktree = vi.fn();
    const client = {
      workspaceByCwd: vi.fn(() => ({
        archiveSessionsData,
        workspaceGitWorktrees,
        workspaceGitWorktreeStatus,
        workspaceGitRemoveWorktree,
      })),
    } as unknown as DaemonClient;

    const entry = makeMergedEntry('/repo/primary', 'sess-dirty', 502, wtPath);
    const preview = await probePrCloseoutPreview({
      client,
      capabilities: FULL_CAPABILITIES,
      workspaces: WORKSPACES,
      entry,
    });
    expect(preview.worktree).toEqual({
      state: 'skipped_dirty',
      path: wtPath,
      dirtyCount: 4,
    });

    const outcome = await executePrCloseout({
      client,
      capabilities: FULL_CAPABILITIES,
      entry,
      preview,
    });
    expect(outcome).toEqual({
      archive: { status: 'succeeded', code: 'archived' },
      worktree: {
        status: 'skipped',
        code: 'worktree_skipped_dirty',
        dirtyCount: 4,
        path: wtPath,
      },
    });
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalled();
  });

  it('blocks untrusted and unknown workspaces without ever falling back to primary', async () => {
    const workspaceByCwd = vi.fn();
    const archiveSessionsData = vi.fn();
    const client = {
      workspaceByCwd,
      archiveSessionsData,
    } as unknown as DaemonClient;

    for (const cwd of ['/repo/untrusted', '/repo/unknown']) {
      const entry = makeMergedEntry(cwd, 'sess-bad', 503, `${cwd}/wt`);
      const preview = await probePrCloseoutPreview({
        client,
        capabilities: FULL_CAPABILITIES,
        workspaces: WORKSPACES,
        entry,
      });
      expect(preview.scopeBlocked).toBe(true);
      const outcome = await executePrCloseout({
        client,
        capabilities: FULL_CAPABILITIES,
        entry,
        preview,
      });
      expect(outcome.archive.code).toBe('scope_blocked');
      expect(outcome.worktree.code).toBe('scope_blocked');
    }

    expect(workspaceByCwd).not.toHaveBeenCalled();
    expect(archiveSessionsData).not.toHaveBeenCalled();
  });

  it('reports daemon refusal safely when a clean worktree becomes dirty before execution', async () => {
    const wtPath = '/repo/primary/.qwen/worktrees/feat-race';
    const workspaceClient = {
      archiveSessionsData: vi.fn(async () => ({
        archived: ['sess-race'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      })),
      workspaceGitWorktrees: vi.fn(async () => ({
        v: 1 as const,
        available: true,
        worktrees: [
          {
            path: wtPath,
            branch: 'feat/race',
            detached: false,
            bare: false,
            isMain: false,
            isWorkspace: false,
          },
        ],
      })),
      workspaceGitWorktreeStatus: vi.fn(async () => ({
        available: true,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
      })),
      workspaceGitRemoveWorktree: vi.fn(async () => {
        const err = new Error('Refused') as Error & {
          body?: { error?: string };
        };
        err.body = { error: 'worktree has uncommitted changes' };
        throw err;
      }),
    };
    const client = {
      workspaceByCwd: vi.fn(() => workspaceClient),
    } as unknown as DaemonClient;

    const entry = makeMergedEntry('/repo/primary', 'sess-race', 504, wtPath);
    const preview = await probePrCloseoutPreview({
      client,
      capabilities: FULL_CAPABILITIES,
      workspaces: WORKSPACES,
      entry,
    });
    const outcome = await executePrCloseout({
      client,
      capabilities: FULL_CAPABILITIES,
      entry,
      preview,
    });
    expect(outcome.archive).toEqual({ status: 'succeeded', code: 'archived' });
    expect(outcome.worktree).toEqual({
      status: 'skipped',
      code: 'worktree_refused',
      reason: 'worktree has uncommitted changes',
      path: wtPath,
    });
  });

  it('falls back to the legacy primary archive surface when workspace-qualified routes are absent', async () => {
    const archiveSessionsData = vi.fn(async () => ({
      archived: ['sess-legacy'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    }));
    const workspaceByCwd = vi.fn();
    const client = {
      archiveSessionsData,
      workspaceByCwd,
    } as unknown as DaemonClient;
    const legacyCapabilities: DaemonCapabilities = {
      ...FULL_CAPABILITIES,
      features: ['session_archive'],
    };
    const wtPath = '/repo/primary/.qwen/worktrees/legacy-wt';
    const entry = makeMergedEntry('/repo/primary', 'sess-legacy', 701, wtPath);

    const preview = await probePrCloseoutPreview({
      client,
      capabilities: legacyCapabilities,
      workspaces: WORKSPACES,
      entry,
    });
    expect(preview.scopeBlocked).toBe(false);
    expect(preview.archive.state).toBe('ready');
    expect(preview.worktree).toEqual({ state: 'unsupported', path: wtPath });

    const outcome = await executePrCloseout({
      client,
      capabilities: legacyCapabilities,
      entry,
      preview,
    });
    expect(outcome.archive).toEqual({ status: 'succeeded', code: 'archived' });
    expect(outcome.worktree).toEqual({
      status: 'skipped',
      code: 'worktree_unsupported',
      path: wtPath,
    });
    expect(archiveSessionsData).toHaveBeenCalledWith(['sess-legacy'], {
      requireIdle: true,
    });
    expect(workspaceByCwd).not.toHaveBeenCalled();
  });

  it('refuses the legacy primary archive surface for a non-primary workspace', async () => {
    const archiveSessionsData = vi.fn(async () => ({
      archived: ['sess-legacy-secondary'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    }));
    const workspaceByCwd = vi.fn();
    const client = {
      archiveSessionsData,
      workspaceByCwd,
    } as unknown as DaemonClient;
    const legacyCapabilities: DaemonCapabilities = {
      ...FULL_CAPABILITIES,
      features: ['session_archive'],
    };
    const wtPath = '/repo/second/.qwen/worktrees/legacy-secondary-wt';
    const entry = makeMergedEntry(
      '/repo/second',
      'sess-legacy-secondary',
      702,
      wtPath,
    );

    const preview = await probePrCloseoutPreview({
      client,
      capabilities: legacyCapabilities,
      workspaces: WORKSPACES,
      entry,
    });
    expect(preview.scope?.kind).toBe('restricted');
    expect(preview.scopeBlocked).toBe(false);
    expect(preview.archive).toEqual({ state: 'unsupported' });
    expect(preview.worktree).toEqual({ state: 'unsupported', path: wtPath });

    const outcome = await executePrCloseout({
      client,
      capabilities: legacyCapabilities,
      entry,
      preview,
    });
    expect(outcome.archive).toEqual({
      status: 'skipped',
      code: 'archive_unsupported',
    });
    expect(outcome.worktree).toEqual({
      status: 'skipped',
      code: 'worktree_unsupported',
      path: wtPath,
    });
    expect(archiveSessionsData).not.toHaveBeenCalled();
    expect(workspaceByCwd).not.toHaveBeenCalled();
  });

  it('does not fall back to the primary archive client when workspace-qualified routes disappear after preview', async () => {
    const workspaceArchive = vi.fn(async () => ({
      archived: ['sess-downgrade'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    }));
    const workspaceByCwd = vi.fn(() => ({
      archiveSessionsData: workspaceArchive,
    }));
    const primaryArchive = vi.fn(async () => ({
      archived: ['sess-downgrade'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    }));
    const client = {
      workspaceByCwd,
      archiveSessionsData: primaryArchive,
    } as unknown as DaemonClient;
    const entry = makeMergedEntry('/repo/second', 'sess-downgrade', 703);

    const preview = await probePrCloseoutPreview({
      client,
      capabilities: FULL_CAPABILITIES,
      workspaces: WORKSPACES,
      entry,
    });
    expect(preview.scope?.kind).toBe('restricted');
    expect(preview.archive).toEqual({ state: 'ready' });

    const outcome = await executePrCloseout({
      client,
      capabilities: { ...FULL_CAPABILITIES, features: ['session_archive'] },
      entry,
      preview,
    });
    expect(outcome.archive).toEqual({
      status: 'skipped',
      code: 'archive_unsupported',
    });
    expect(workspaceArchive).not.toHaveBeenCalled();
    expect(primaryArchive).not.toHaveBeenCalled();
  });
});

describe('triage-actions batch PR refresh', () => {
  it('routes refreshes to each owning workspace and reports partial failures cleanly', async () => {
    const refreshedWorkspaces: string[] = [];
    const progress: Array<[number, number]> = [];
    const refreshCalls: Array<[string, string, number]> = [];
    const client = {
      workspaceByCwd: (cwd: string) => ({
        refreshSessionPr: async (
          sessionId: string,
          prNumber: number,
        ): Promise<DaemonSessionPrInfo> => {
          refreshCalls.push([cwd, sessionId, prNumber]);
          if (prNumber === 602) throw new Error('rate limited');
          return {
            number: prNumber,
            url: `https://github.com/QwenLM/qwen-code/pull/${prNumber}`,
            state: 'open',
          };
        },
      }),
    } as unknown as DaemonClient;

    const entries = [
      makeMergedEntry('/repo/primary', 's-1', 601),
      makeMergedEntry('/repo/second', 's-2', 602),
      makeMergedEntry('/repo/second', 's-3', 603),
    ];
    const result = await runBatchPrRefresh({
      entries,
      client,
      capabilities: FULL_CAPABILITIES,
      workspaces: WORKSPACES,
      sessionPrRefreshEnabled: true,
      onRefreshWorkspace: (cwd) => refreshedWorkspaces.push(cwd),
      onProgress: (done, total) => progress.push([done, total]),
    });

    expect(result.refreshed).toBe(2);
    expect(result.failedKeys).toEqual([entries[1]!.key]);
    expect(refreshCalls).toEqual(
      expect.arrayContaining([
        ['/repo/primary', 's-1', 601],
        ['/repo/second', 's-2', 602],
        ['/repo/second', 's-3', 603],
      ]),
    );
    expect(new Set(refreshedWorkspaces)).toEqual(
      new Set(['/repo/primary', '/repo/second']),
    );
    expect(progress.at(-1)).toEqual([3, 3]);
  });

  it('caps in-flight refreshes and reports progress as each finishes', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const gates: Array<() => void> = [];
    const progress: Array<[number, number]> = [];
    const client = {
      workspaceByCwd: () => ({
        refreshSessionPr: (_sessionId: string, prNumber: number) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          return new Promise<DaemonSessionPrInfo>((resolve) => {
            gates.push(() => {
              inFlight -= 1;
              resolve({
                number: prNumber,
                url: `https://github.com/QwenLM/qwen-code/pull/${prNumber}`,
                state: 'open',
              });
            });
          });
        },
      }),
    } as unknown as DaemonClient;

    const entries = Array.from({ length: 6 }, (_, index) =>
      makeMergedEntry('/repo/primary', `s-${index}`, 700 + index),
    );
    const run = runBatchPrRefresh({
      entries,
      client,
      capabilities: FULL_CAPABILITIES,
      workspaces: WORKSPACES,
      sessionPrRefreshEnabled: true,
      onProgress: (done, total) => progress.push([done, total]),
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    expect(inFlight).toBe(BATCH_PR_REFRESH_CONCURRENCY);
    expect(maxInFlight).toBe(BATCH_PR_REFRESH_CONCURRENCY);

    while (gates.length > 0) {
      gates.shift()?.();
      await settle();
      expect(maxInFlight).toBeLessThanOrEqual(BATCH_PR_REFRESH_CONCURRENCY);
    }
    const result = await run;

    expect(result.refreshed).toBe(6);
    expect(result.failedKeys).toEqual([]);
    expect(maxInFlight).toBe(BATCH_PR_REFRESH_CONCURRENCY);
    expect(progress.at(-1)).toEqual([6, 6]);
  });
});
