/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  mockWt,
  mockBranchOps,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect } from 'vitest';
import {
  SessionNotFoundError,
  SystemOverloadedError,
} from './acp-session-bridge.js';

describe('createServeApp', () => {
  describe('POST /session', () => {
    it('400 when worktree is requested on a non-git workspace', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(false),
      });

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: {} });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('worktree_not_git_repo');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
      }
    });

    it.each(['../escape', 'agent-1234567'])(
      '400 when worktree slug %s is invalid',
      async (slug) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
        });

        try {
          const res = await request(app)
            .post('/session')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ worktree: { slug } });

          expect(res.status).toBe(400);
          expect(res.body.code).toBe('worktree_invalid_slug');
          expect(bridge.calls).toHaveLength(0);
        } finally {
          mockWt.impl = undefined;
        }
      },
    );

    it('400 when worktree is not an object', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ worktree: 'yes' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_worktree');
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when branch name ends with .git', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ branch: { name: 'feature.git' } });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('branch_invalid_name');
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when branch and worktree are both requested', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ branch: { name: 'feat/x' }, worktree: {} });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('branch_and_worktree_conflict');
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when branch is not an object', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ branch: 'feat/x' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_branch');
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when branch name is empty', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ branch: { name: '' } });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('branch_invalid_name');
      expect(bridge.calls).toHaveLength(0);
    });

    it.each([
      'feat/../x',
      'feat//x',
      'feat@{1}',
      'feat.lock',
      '.hidden',
      '-feat',
      'HEAD',
    ])('400 when branch name %s is rejected by validation', async (name) => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ branch: { name } });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('branch_invalid_name');
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when branch is requested on a non-git workspace', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(false),
      });

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('branch_not_git_repo');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
      }
    });

    it('500 when worktree creation fails', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        createUserWorktree: () =>
          Promise.resolve({ success: false, error: 'disk full' }),
      });

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: {} });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe('worktree_create_failed');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
      }
    });

    // ── Branch git-mutation path tests ──────────────────────────────
    // These exercise the paths that actually mutate git state
    // (exists, dirty, checkout -b, rollback) by mocking
    // ../server/git-branch-ops.js via mockBranchOps.

    it('409 when branch already exists', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.branchExists = () => Promise.resolve(true);

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('branch_already_exists');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.branchExists = undefined;
      }
    });

    it('409 when working tree is dirty', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.isDirtyTree = () => Promise.resolve(true);

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('branch_dirty_tree');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.isDirtyTree = undefined;
      }
    });

    it('500 when git checkout -b fails', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');
      mockBranchOps.createBranch = () =>
        Promise.reject(new Error('fatal: cannot lock ref'));

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe('branch_checkout_failed');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        mockBranchOps.createBranch = undefined;
      }
    });

    it('rolls back the partial branch when checkout fails after HEAD moved', async () => {
      // `git checkout -b` can reject AFTER git already created the branch and
      // moved HEAD (e.g. a failing post-checkout hook). The route must roll
      // back: restore the base ref and delete the partially-created branch,
      // rather than leaving the shared workspace on the new branch.
      const rollbackCalls: string[] = [];
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');
      mockBranchOps.createBranch = () =>
        Promise.reject(new Error('fatal: post-checkout hook failed'));
      mockBranchOps.checkoutRef = () => {
        rollbackCalls.push('checkout');
        return Promise.resolve();
      };
      mockBranchOps.deleteBranch = () => {
        rollbackCalls.push('delete');
        return Promise.resolve();
      };

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe('branch_checkout_failed');
        // The raw git error (which can embed the workspace path) is not
        // surfaced to the caller.
        expect(res.body.error).toBe('Failed to create branch');
        expect(rollbackCalls).toContain('checkout');
        expect(rollbackCalls).toContain('delete');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        mockBranchOps.createBranch = undefined;
        mockBranchOps.checkoutRef = undefined;
        mockBranchOps.deleteBranch = undefined;
      }
    });

    it('409 when a live non-worktree session already runs in the workspace', async () => {
      // A concurrent current-branch session shares the working tree; creating
      // a branch would move the shared HEAD out from under it.
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'live-session',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('branch_session_conflict');
        expect(res.body.existingSessionId).toBe('live-session');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('allows branch creation when only a worktree session shares the workspace', async () => {
      // Worktree sessions run in their own checkout, so moving the main HEAD
      // does not affect them.
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'wt-session',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            worktree: { slug: 'task', path: '/tmp/wt', branch: 'wt-task' },
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(200);
        expect(bridge.calls).toHaveLength(1);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('allows branch creation when only the hidden agent host shares the workspace', async () => {
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'agent-host',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            sourceType: 'agent-host',
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(200);
        expect(bridge.calls).toHaveLength(1);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('allows branch creation when only a resident mesh agent shares the workspace', async () => {
      // A mesh agent body session is daemon-driven and holds no user edits;
      // it must not block branch creation any more than the hidden host does.
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'agent-body',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            sourceType: 'agent',
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(200);
        expect(bridge.calls).toHaveLength(1);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('allows branch creation when the sharing session has no attached client', async () => {
      // A detached session (e.g. left behind by a "new chat") is not actively
      // running, so it must not block a fresh branch session.
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'detached-session',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 0,
            hasActivePrompt: false,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(200);
        expect(bridge.calls).toHaveLength(1);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('400 on branch names exceeding the byte-length caps', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const names = [
        'a'.repeat(201), // single component over the 200-byte cap
        `feat/${'a'.repeat(201)}`, // a nested component over the cap
        'a'.repeat(1001), // total over the 1000-byte cap
        // ~86 CJK chars in one component exceed 255 UTF-8 bytes (3 bytes
        // each) — the realistic pasted-name trigger now that Unicode is
        // allowed, which previously surfaced a path-leaking 500.
        '功'.repeat(86),
      ];
      for (const name of names) {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name } });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('branch_invalid_name');
      }
      // Validation rejects before any spawn.
      expect(bridge.calls).toHaveLength(0);
    });

    it('accepts a branch name at the byte-length boundary', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      // A 200-byte component is exactly at the cap; it must pass name
      // validation and only fail the later git-repo check.
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(false),
        getCurrentBranch: () => Promise.resolve('main'),
      });

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'a'.repeat(200) } });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('branch_not_git_repo');
      } finally {
        mockWt.impl = undefined;
      }
    });

    it('200 with branch metadata on successful branch creation', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(200);
        expect(bridge.calls).toHaveLength(1);
        expect(bridge.calls[0].branch).toEqual({
          name: 'feat/x',
          baseBranch: 'main',
          baseCommit: 'abc123',
        });
        expect(bridge.calls[0]?.sessionScope).toBe('thread');
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('200 records a plain session start commit from HEAD at creation', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockBranchOps.getHeadCommit = () => Promise.resolve('plainhead');

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});

        expect(res.status).toBe(200);
        expect(bridge.calls).toHaveLength(1);
        expect(bridge.calls[0].baseCommit).toBe('plainhead');
        expect(bridge.calls[0].branch).toBeUndefined();
        expect(bridge.calls[0].worktree).toBeUndefined();
      } finally {
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('refuses a fresh branch before git mutation while overloaded', async () => {
      const rollbackCalls: string[] = [];
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new SystemOverloadedError('cpu_load', 2.5, 20);
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        {
          bridge,
          getLoadAdmissionSnapshot: () => ({
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.5,
            eventLoopLagP99Ms: 20,
            sampledAtMs: 1_000,
          }),
        },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');
      mockBranchOps.checkoutRef = () => {
        rollbackCalls.push('checkout');
        return Promise.resolve();
      };
      mockBranchOps.deleteBranch = () => {
        rollbackCalls.push('delete');
        return Promise.resolve();
      };

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/overloaded' } });

        expect(res.status).toBe(503);
        expect(res.headers['retry-after']).toBe('15');
        expect(res.body).toMatchObject({
          code: 'system_overloaded',
          reason: 'cpu_load',
          loadRatio: 2.5,
          eventLoopLagP99Ms: 20,
        });
        expect(rollbackCalls).toEqual([]);
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        mockBranchOps.checkoutRef = undefined;
        mockBranchOps.deleteBranch = undefined;
      }
    });

    it('rolls back the branch when spawn fails', async () => {
      const rollbackCalls: string[] = [];
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new Error('spawn failed');
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');
      mockBranchOps.checkoutRef = () => {
        rollbackCalls.push('checkout');
        return Promise.resolve();
      };
      mockBranchOps.deleteBranch = () => {
        rollbackCalls.push('delete');
        return Promise.resolve();
      };

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(500);
        expect(rollbackCalls).toContain('checkout');
        expect(rollbackCalls).toContain('delete');
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        mockBranchOps.checkoutRef = undefined;
        mockBranchOps.deleteBranch = undefined;
      }
    });

    it('rollback skips branch deletion when the base-ref checkout fails', async () => {
      const rollbackCalls: string[] = [];
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new Error('spawn failed');
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');
      mockBranchOps.checkoutRef = () => {
        rollbackCalls.push('checkout');
        return Promise.reject(new Error('checkout failed'));
      };
      mockBranchOps.deleteBranch = () => {
        rollbackCalls.push('delete');
        return Promise.resolve();
      };

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/x' } });

        expect(res.status).toBe(500);
        expect(rollbackCalls).toContain('checkout');
        // The workspace is still on the new branch, so deleting it is
        // skipped; an orphaned branch is preferred over relying on git's
        // checked-out-branch protection.
        expect(rollbackCalls).not.toContain('delete');
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        mockBranchOps.checkoutRef = undefined;
        mockBranchOps.deleteBranch = undefined;
      }
    });

    it('400 on branch names containing whitespace or control characters', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      // The server-side whitelist only permits Unicode letters/numbers and
      // `._/-`; everything git forbids (whitespace, control chars, DEL, and
      // `~^:?*[`) is rejected before any git operation runs.
      const names = [
        'foo bar',
        `foo${String.fromCharCode(9)}bar`, // tab
        `foo${String.fromCharCode(10)}bar`, // newline
        `foo${String.fromCharCode(0)}bar`, // NUL
        `foo${String.fromCharCode(31)}bar`, // control
        `foo${String.fromCharCode(127)}bar`, // DEL
        'foo~bar',
        'foo^bar',
        'foo:bar',
        'foo?bar',
        'foo*bar',
        'foo[bar',
      ];
      for (const name of names) {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name } });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('branch_invalid_name');
      }
      // Validation rejects before any spawn, so the raw git error (which can
      // include workspace paths) never reaches the caller as a 500.
      expect(bridge.calls).toHaveLength(0);
    });

    it('self-heals a stale branch entry when the prior session is gone (no spurious 409)', async () => {
      const reaped = new Set<string>();
      const bridge = fakeBridge({
        summaryImpl: (sessionId: string) => {
          if (reaped.has(sessionId)) {
            throw new SessionNotFoundError(sessionId);
          }
          return {
            sessionId,
            workspaceCwd: WS_BOUND,
            attached: true,
            clientId: 'client-0',
          };
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        const first = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/first' } });
        expect(first.status).toBe(200);

        // Simulate the branch session being reaped without an explicit
        // DELETE (channel exited -> the bridge drops it from its map), so
        // getSessionSummary now throws for it.
        reaped.add(first.body.sessionId);

        // The next branch POST must transparently clean the stale entry and
        // proceed, not surface a spurious 409 that needs a client retry.
        const second = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/second' } });
        expect(second.status).toBe(200);
        expect(second.body.code).toBeUndefined();
        expect(second.body.sessionId).not.toBe(first.body.sessionId);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('409 when a branch session is already active for the workspace', async () => {
      const bridge = fakeBridge({
        summaryImpl: (sessionId: string) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          attached: true,
          clientId: 'client-0',
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        // First request succeeds and registers the branch session.
        const first = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/first' } });
        expect(first.status).toBe(200);

        // Second request for the same workspace should conflict.
        const second = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ branch: { name: 'feat/second' } });
        expect(second.status).toBe(409);
        expect(second.body.code).toBe('branch_session_conflict');
        expect(second.body.existingSessionId).toBe(first.body.sessionId);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('409 on concurrent branch creation race (reserve re-checks activeBranchSessions)', async () => {
      const bridge = fakeBridge({
        summaryImpl: (sessionId: string) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          attached: true,
          clientId: 'client-0',
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
      });

      // A blocks in createBranch; B blocks in getHeadCommit (after
      // passing the early guard). A completes and registers; B
      // resumes and the reserve re-check rejects it.
      let releaseCreate!: () => void;
      let signalCreate!: () => void;
      const createEntered = new Promise<void>((r) => {
        signalCreate = r;
      });
      const createGate = new Promise<void>((r) => {
        releaseCreate = r;
      });
      let createCalls = 0;
      mockBranchOps.createBranch = () => {
        createCalls++;
        if (createCalls === 1) {
          signalCreate();
          return createGate;
        }
        return Promise.resolve();
      };

      let releaseHead!: () => void;
      let signalHead!: () => void;
      const headEntered = new Promise<void>((r) => {
        signalHead = r;
      });
      const headGate = new Promise<string | undefined>((r) => {
        releaseHead = () => r('abc123');
      });
      let headCalls = 0;
      mockBranchOps.getHeadCommit = () => {
        headCalls++;
        if (headCalls === 1) return Promise.resolve('abc123');
        signalHead();
        return headGate;
      };

      try {
        // supertest lazily sends the request on .then()/.end(), so
        // wrap in a real promise that starts the request immediately.
        const firstPromise = new Promise<request.Response>(
          (resolve, reject) => {
            request(app)
              .post('/session')
              .set('Host', `127.0.0.1:${baseOpts.port}`)
              .send({ branch: { name: 'feat/first' } })
              .end((err, res) => (err ? reject(err) : resolve(res)));
          },
        );
        await createEntered;

        const secondPromise = new Promise<request.Response>(
          (resolve, reject) => {
            request(app)
              .post('/session')
              .set('Host', `127.0.0.1:${baseOpts.port}`)
              .send({ branch: { name: 'feat/second' } })
              .end((err, res) => (err ? reject(err) : resolve(res)));
          },
        );
        await headEntered;

        releaseCreate();
        const first = await firstPromise;
        expect(first.status).toBe(200);

        releaseHead();
        const second = await secondPromise;
        expect(second.status).toBe(409);
        expect(second.body.code).toBe('branch_session_conflict');
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        mockBranchOps.createBranch = undefined;
      }
    });
  });
});
