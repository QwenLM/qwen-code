/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { WebShellLanguage } from '../../../i18n';
import { createWorkerGatewayClient } from './worker-gateway-client';
import {
  buildAddRootCommand,
  extractWorktreeErrorDetails,
  formatWorktreeTargetPathPreview,
  isValidWorktreeBaseRef,
  isValidWorktreeBranchName,
  withWorktreeTimeout,
  WORKTREE_REQUEST_TIMEOUT_MS,
} from './worker-worktree-client';
import {
  getWorkerWorkspaceMessages,
  worktreeFailureMessage,
} from './worker-workspace-messages';

describe('worker-worktree-client & gateway worktree API', () => {
  const workspaceId = 'pw_0123456789abcdef';
  const cleanPreflight = {
    isLinkedWorktree: true,
    canonicalRoot: '/srv/git/.qwen-worker-worktrees/repo/feat-new',
    branch: 'feat/new',
    canRemove: true,
    forceOverridable: true,
    blockers: [],
    dirtyCount: 0,
    untrackedCount: 0,
    unpushedCount: 0,
    ignoredCount: 0,
    scanComplete: true,
    supportsExpectedBranch: true,
    workspaceUnbound: true,
  };

  it.each(['', 'HEAD', 'feat/../other'])(
    'rejects invalid branch confirmation %j before sending a removal',
    async (expectedBranch) => {
      const request = vi.fn(async () =>
        Response.json({ ok: true, worktreeRemoved: true, branchDeleted: true }),
      );
      const client = createWorkerGatewayClient({ request });
      await expect(
        client.removeWorktree(workspaceId, {
          deleteBranch: true,
          expectedBranch,
          forceDeleteBranch: true,
        }),
      ).rejects.toThrow('Invalid worktree branch confirmation');
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each([
    { branchDeleted: false },
    { branchDeleted: false, worktreeRemoved: false },
    { branchDeleted: true, alreadyRemoved: true },
  ])('rejects inconsistent removal evidence %j', async (evidence) => {
    const client = createWorkerGatewayClient({
      request: async () =>
        Response.json({ ok: true, workspaceUnbound: true, ...evidence }),
    });
    await expect(client.removeWorktree(workspaceId)).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it.each([
    { dirtyCount: -1 },
    { untrackedCount: 0.5 },
    { unpushedCount: Number.MAX_SAFE_INTEGER + 1 },
    { ignoredCount: '0' },
  ])(
    'rejects an otherwise clean preflight with invalid counts %j',
    async (counts) => {
      const client = createWorkerGatewayClient({
        request: async () => Response.json({ ...cleanPreflight, ...counts }),
      });
      await expect(
        client.preflightRemoveWorktree(workspaceId),
      ).rejects.toMatchObject({
        code: 'invalid_response',
      });
    },
  );

  it('aborts the request at the deadline even if the transport never settles', async () => {
    vi.useFakeTimers();
    try {
      const onAbort = vi.fn();
      const pending = withWorktreeTimeout(undefined, (signal) => {
        signal.addEventListener('abort', onAbort);
        return new Promise<never>(() => {});
      });
      vi.advanceTimersByTime(WORKTREE_REQUEST_TIMEOUT_MS - 1);
      expect(onAbort).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onAbort).toHaveBeenCalledTimes(1);
      await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([undefined, true])(
    'prioritizes absence over old disk flags (%s)',
    async (worktreeRemoved) => {
      const absent = {
        ok: true,
        workspaceUnbound: true,
        alreadyRemoved: true,
        branchDeleted: false,
      };
      const client = createWorkerGatewayClient({
        request: async () => Response.json({ ...absent, worktreeRemoved }),
      });
      expect(await client.removeWorktree(workspaceId)).toStrictEqual(absent);
    },
  );

  it('keeps only explicit evidence from sanitized conflict details', () => {
    expect(
      extractWorktreeErrorDetails({
        workspaceBound: 'true',
        workspaceUnbound: 1,
        scanComplete: false,
        ignoredCount: 0,
        dirtyCount: -1,
        compensation: 'retained',
      }),
    ).toStrictEqual({
      scanComplete: false,
      ignoredCount: 0,
      compensation: 'retained',
    });
  });

  it('sends exact wire payloads for inspect, create, preflightRemove, and remove', async () => {
    const replies = [
      {
        isGitRepo: true,
        isLinkedWorktree: false,
        mainRepoRoot: '/srv/git/repo',
        currentBranch: 'main',
        branches: ['main', 'feat/old'],
        defaultTargetParent: '/srv/git',
        canCreate: true,
        suggestedParents: ['/srv/git'],
      },
      {
        workspace: {
          workspaceId: 'pw_fedcba9876543210',
          nodeId: 'node-1',
          canonicalRoot: '/srv/git/.qwen-worker-worktrees/repo/feat-new',
          virtualMountRoot: '/personal/pw_fedcba9876543210',
          aliasPath: '/personal/pw_fedcba9876543210',
          displayName: 'repo (feat/new)',
          isolationClass: 'session',
          sourceWorkspaceId: workspaceId,
        },
        branch: 'feat/new',
        baseCommit: 'a'.repeat(40),
        sourceWorkspaceId: workspaceId,
      },
      cleanPreflight,
      {
        ok: true,
        worktreeRemoved: true,
        branchDeleted: true,
      },
    ];
    let index = 0;
    const request = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      return Response.json(replies[index++]);
    });
    const client = createWorkerGatewayClient({ request });
    const signal = new AbortController().signal;

    const inspect = await client.inspectWorktree(workspaceId, signal);
    expect(inspect.canCreate).toBe(true);
    expect(inspect.branches).toEqual(['main', 'feat/old']);

    const created = await client.createWorktree(
      workspaceId,
      {
        branchName: 'feat/new',
        baseRef: 'main',
        displayName: 'My Task',
        idempotencyKey: 'idem-1',
      },
      signal,
    );
    expect(created.workspace.workspaceId).toBe('pw_fedcba9876543210');
    expect(created.workspace.sourceWorkspaceId).toBe(workspaceId);

    const preflight = await client.preflightRemoveWorktree(
      'pw_fedcba9876543210',
      signal,
    );
    expect(preflight).toEqual(replies[2]);

    const removed = await client.removeWorktree(
      'pw_fedcba9876543210',
      {
        force: false,
        deleteBranch: true,
        expectedBranch: 'feat/new',
        forceDeleteBranch: false,
      },
      signal,
    );
    expect(removed).toEqual({
      ok: true,
      worktreeRemoved: true,
      branchDeleted: true,
    });

    expect(
      request.mock.calls.map(([url, init]) => [
        url,
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      [
        `/v1/personal-workers/workspaces/${workspaceId}/worktree`,
        { operation: 'inspect' },
      ],
      [
        `/v1/personal-workers/workspaces/${workspaceId}/worktree`,
        {
          operation: 'create',
          branchName: 'feat/new',
          baseRef: 'main',
          displayName: 'My Task',
          idempotencyKey: 'idem-1',
        },
      ],
      [
        '/v1/personal-workers/workspaces/pw_fedcba9876543210/worktree',
        { operation: 'preflightRemove' },
      ],
      [
        '/v1/personal-workers/workspaces/pw_fedcba9876543210/worktree',
        {
          operation: 'remove',
          force: false,
          deleteBranch: true,
          expectedBranch: 'feat/new',
          forceDeleteBranch: false,
        },
      ],
    ]);
  });

  it('preserves optional isWorktree on readWorkspaceGit status and rejects invalid booleans', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ branch: 'feat/wt', changed: 1, isWorktree: true }),
      )
      .mockResolvedValueOnce(
        Response.json({ branch: 'main', changed: 0, isWorktree: false }),
      )
      .mockResolvedValueOnce(
        Response.json({ branch: 'main', changed: 0, isWorktree: 'yes' }),
      );
    const client = createWorkerGatewayClient({ request });

    await expect(
      client.readWorkspaceGit(workspaceId, 'status'),
    ).resolves.toEqual({
      branch: 'feat/wt',
      changed: 1,
      isWorktree: true,
    });
    await expect(
      client.readWorkspaceGit(workspaceId, 'status'),
    ).resolves.toEqual({
      branch: 'main',
      changed: 0,
      isWorktree: false,
    });
    await expect(
      client.readWorkspaceGit(workspaceId, 'status'),
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('rejects malformed worktree responses with invalid_response', async () => {
    const badClient = createWorkerGatewayClient({
      request: async () => Response.json({ invalid: true }),
    });
    await expect(badClient.inspectWorktree(workspaceId)).rejects.toMatchObject({
      code: 'invalid_response',
    });
    await expect(
      badClient.createWorktree(workspaceId, { branchName: 'feat/x' }),
    ).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(
      badClient.preflightRemoveWorktree(workspaceId),
    ).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(badClient.removeWorktree(workspaceId)).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('validates branch names, base refs, target path previews, and error details', () => {
    expect(isValidWorktreeBranchName('feat/dw5-ui')).toBe(true);
    expect(isValidWorktreeBranchName('HEAD')).toBe(false);
    expect(isValidWorktreeBranchName('-bad')).toBe(false);
    expect(isValidWorktreeBranchName('a..b')).toBe(false);
    expect(isValidWorktreeBranchName('feat/.hidden')).toBe(false);
    expect(isValidWorktreeBranchName('feat/x.lock')).toBe(false);

    expect(isValidWorktreeBaseRef('HEAD')).toBe(true);
    expect(isValidWorktreeBaseRef('origin/main')).toBe(true);
    expect(isValidWorktreeBaseRef('bad ref')).toBe(false);

    expect(
      formatWorktreeTargetPathPreview(
        '/srv/git',
        '/srv/git/qwen-code',
        'feat/dw5',
      ),
    ).toBe('/srv/git/.qwen-worker-worktrees/qwen-code/feat-dw5');
    expect(
      formatWorktreeTargetPathPreview(
        'C:\\Users\\dev\\git',
        'C:\\Users\\dev\\git\\repo',
        '',
      ),
    ).toBe('C:\\Users\\dev\\git\\.qwen-worker-worktrees\\repo\\<branch>');
    expect(
      formatWorktreeTargetPathPreview(null, '/srv/git/repo', 'feat/x'),
    ).toBeNull();

    expect(
      formatWorktreeTargetPathPreview('/srv', '/srv/project', '任务'),
    ).toBe('/srv/.qwen-worker-worktrees/project/wt');
    expect(
      formatWorktreeTargetPathPreview('/srv', '/srv/project', '', '分支'),
    ).toBe('/srv/.qwen-worker-worktrees/project/<分支>');
    expect(buildAddRootCommand('/srv/git')).toBe(
      'qwen worker roots add /srv/git',
    );
    expect(buildAddRootCommand("/srv/a'b/$HOME")).toBe(
      "qwen worker roots add '/srv/a'\\''b/$HOME'",
    );
    expect(buildAddRootCommand("C:\\Dev Folder\\a'b")).toBe(
      "qwen worker roots add 'C:\\Dev Folder\\a''b'",
    );
    expect(buildAddRootCommand(undefined)).toBe('');

    expect(
      extractWorktreeErrorDetails({
        parentDir: '/srv/git',
        suggestedParents: ['/srv/other'],
        dirtyCount: 2,
        untrackedCount: 1,
        unpushedCount: 3,
        workspaceUnbound: true,
        compensation: 'cleaned',
        blockers: [
          { code: 'worktree_dirty', overridable: true, message: 'Dirty' },
        ],
      }),
    ).toEqual({
      parentDir: '/srv/git',
      suggestedParents: ['/srv/other'],
      dirtyCount: 2,
      untrackedCount: 1,
      unpushedCount: 3,
      workspaceUnbound: true,
      compensation: 'cleaned',
      blockers: [
        { code: 'worktree_dirty', overridable: true, message: 'Dirty' },
      ],
    });
  });

  it('provides complete localized worktree copy across all 6 Web Shell locales', () => {
    const locales: WebShellLanguage[] = [
      'en',
      'zh-CN',
      'zh-TW',
      'ja',
      'ru',
      'ar',
    ];
    const blockerCodes = [
      'worktree_not_linked',
      'worktree_scope_invalid',
      'worktree_active_lease',
      'workspace_conflict',
      'worktree_git_busy',
      'worktree_nested_repository',
      'worktree_submodule_unsupported',
      'workspace_git_unavailable',
      'worktree_dirty',
      'worktree_unpushed_commits',
      'worktree_unretained_commit',
    ];
    for (const locale of locales) {
      const msg = getWorkerWorkspaceMessages(locale);
      expect(msg.createWorktreeAction.length).toBeGreaterThan(0);
      expect(msg.removeWorktreeAction.length).toBeGreaterThan(0);
      expect(msg.createWorktreeTitle.length).toBeGreaterThan(0);
      expect(msg.worktreeParentOutsideRootsTitle.length).toBeGreaterThan(0);
      expect(msg.worktreeParentOutsideRootsBody('/srv/git')).toContain(
        '/srv/git',
      );
      expect(msg.worktreeUnsupported.length).toBeGreaterThan(0);
      expect(msg.removeWorktreeTitle.length).toBeGreaterThan(0);
      for (const text of [
        msg.worktreeRequestTimedOut,
        msg.worktreeRequestFailed,
        msg.workspaceChanged,
        msg.worktreeOperationInProgress,
        msg.worktreeParentNotEligibleTitle,
        msg.worktreeParentNotEligibleBody,
        msg.worktreeRegistrationRetained,
        msg.removeWorktreeAlreadyRemovedNotice,
        msg.removeWorktreeUnbindOnly,
        msg.worktreeBranchWord,
      ])
        expect(text.length).toBeGreaterThan(0);
      expect(
        worktreeFailureMessage(msg, 'personal_worker_offline', 'F'),
      ).not.toBe('F');
      expect(
        worktreeFailureMessage(msg, 'worker_gateway_timeout', 'F'),
      ).not.toBe('F');
      expect(worktreeFailureMessage(msg, 'unknown_code', 'F')).toBe('F');
      const counts = msg.removeWorktreeCountsSummary(2, 1, 3, 4);
      for (const n of ['1', '2', '3', '4']) expect(counts).toContain(n);
      expect(msg.removeWorktreeScanIncomplete).not.toBe(
        msg.removeWorktreeScanUnknown,
      );
      expect(msg.removeWorktreeDeleteBranchLabel('feat/a')).toContain('feat/a');
      expect(msg.removeWorktreeForceDeleteBranchLabel('feat/a')).toContain(
        'feat/a',
      );
      expect(msg.removeWorktreeBranchNotMerged('feat/a')).toContain('feat/a');
      expect(msg.removeWorktreeBranchDeleteFailed('feat/a')).toContain(
        'feat/a',
      );
      for (const code of blockerCodes) {
        const text = msg.worktreeBlockerMessage(code, 'FALLBACK');
        expect(text.length).toBeGreaterThan(0);
        expect(text).not.toBe('FALLBACK');
      }
      expect(msg.worktreeBlockerMessage('unknown_code', 'FALLBACK')).toBe(
        'FALLBACK',
      );
    }
  });
});
