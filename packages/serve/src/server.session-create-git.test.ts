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
  fakeDaemonLog,
  makeWorkspaceRuntimeForTest,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import {
  SessionNotFoundError,
  SystemOverloadedError,
} from './acp-session-bridge.js';
import * as path from 'node:path';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';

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

describe('createServeApp session create worktree isolation', () => {
  describe('POST /session', () => {
    // ── Worktree isolation ──────────────────────────────────────────

    it('creates a worktree session and relocates via changeSessionCwd', async () => {
      const bridge = fakeBridge();
      const createMarker = vi.fn().mockResolvedValue(undefined);
      const writeSidecar = vi.fn().mockResolvedValue(undefined);
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      // Mirror the real detached contract: createUserWorktree returns
      // branch:'' when detached, never the slug-derived name.
      const mockCreate = vi.fn().mockResolvedValue({
        success: true,
        worktree: {
          path: worktreePath,
          branch: '',
        },
      });
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        createUserWorktree: mockCreate,
      });
      mockWt.realpath = (p) => p;
      mockWt.createMarker = createMarker;
      mockWt.writeSidecar = writeSidecar;
      const baseCommit = 'b'.repeat(40);
      mockBranchOps.getHeadCommit = () => Promise.resolve(baseCommit);

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toEqual({
          slug: 'my-task',
          path: worktreePath,
          branch: '',
          baseCommit,
          baseBranch: 'main',
        });
        expect(res.body.worktreeState).toBe('persisted-v1');
        expect(bridge.calls[0]?.sessionScope).toBe('thread');
        expect(bridge.changeSessionCwdCalls).toHaveLength(1);
        expect(bridge.changeSessionCwdCalls[0]?.path).toBe(worktreePath);
        expect(bridge.changeSessionCwdCalls[0]?.allowedRoots).toEqual([
          path.join(WS_BOUND, '.qwen', 'worktrees'),
        ]);
        expect(mockCreate).toHaveBeenCalledWith('my-task', 'main', {
          carryDirtyState: true,
          detached: true,
        });
        expect(createMarker).toHaveBeenCalledWith(worktreePath, 'fake-0');
        // The sidecar must record the base the worktree starts from:
        // handoff back to local promotes a branch only when HEAD moved
        // past originalHeadCommit, so an empty base would silently skip
        // the promotion and leave the agent's commits in the worktree.
        expect(writeSidecar).toHaveBeenCalledWith(
          expect.stringMatching(/fake-0\.worktree\.json$/),
          {
            slug: 'my-task',
            worktreePath,
            worktreeBranch: '',
            originalCwd: WS_BOUND,
            workspaceCwd: WS_BOUND,
            originalBranch: 'main',
            originalHeadCommit: baseCommit,
            worktreeBase: baseCommit,
          },
        );
      } finally {
        mockBranchOps.getHeadCommit = undefined;
        mockWt.createMarker = undefined;
        mockWt.writeSidecar = undefined;
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('records and persists the worktree start commit when HEAD resolves', async () => {
      // The base tip the worktree is created from is the session's immutable
      // start commit. It must reach both the live summary (worktree.baseCommit)
      // and the durable sidecar (originalHeadCommit) so a daemon restart still
      // scopes the commit fallback to <baseCommit>..HEAD instead of suppressing.
      mockBranchOps.getHeadCommit = () => Promise.resolve('wtbase123');
      const bridge = fakeBridge();
      const createMarker = vi.fn().mockResolvedValue(undefined);
      const writeSidecar = vi.fn().mockResolvedValue(undefined);
      const worktreePath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: { path: worktreePath, branch: 'worktree-my-task' },
          }),
      });
      mockWt.realpath = (p) => p;
      mockWt.createMarker = createMarker;
      mockWt.writeSidecar = writeSidecar;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(200);
        expect(res.body.worktree).toEqual({
          slug: 'my-task',
          path: worktreePath,
          branch: 'worktree-my-task',
          baseCommit: 'wtbase123',
          baseBranch: 'main',
        });
        expect(writeSidecar).toHaveBeenCalledWith(
          expect.stringMatching(/fake-0\.worktree\.json$/),
          expect.objectContaining({ originalHeadCommit: 'wtbase123' }),
        );
      } finally {
        mockBranchOps.getHeadCommit = undefined;
        mockWt.createMarker = undefined;
        mockWt.writeSidecar = undefined;
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('409 when the workspace has no commits to base a worktree on', async () => {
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
      mockBranchOps.getHeadCommit = () => Promise.resolve(undefined);

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_base_unavailable');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockBranchOps.getHeadCommit = undefined;
        mockWt.impl = undefined;
      }
    });

    it('409 when the workspace has an in-progress merge (R12-1)', async () => {
      // An unmerged index makes the dirty carry refuse with a typed code;
      // the route must surface a readable 409, not a 500 daemon fault.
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
          Promise.resolve({
            success: false,
            code: 'worktree_merge_in_progress',
            error: 'The workspace has an in-progress merge or rebase',
          }),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('b'.repeat(40));

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_merge_in_progress');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockBranchOps.getHeadCommit = undefined;
        mockWt.impl = undefined;
      }
    });

    it('refuses a fresh worktree session before creating a worktree while overloaded', async () => {
      const createUserWorktree = vi.fn().mockResolvedValue({
        success: true,
        worktree: {
          path: `${WS_BOUND}/.qwen/worktrees/overloaded`,
          branch: '',
        },
      });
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
        createUserWorktree,
        removeUserWorktree: () => Promise.resolve(),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('abc123');

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'overloaded' } });

        expect(res.status).toBe(503);
        expect(res.headers['retry-after']).toBe('15');
        expect(res.body).toMatchObject({
          code: 'system_overloaded',
          reason: 'cpu_load',
          loadRatio: 2.5,
          eventLoopLagP99Ms: 20,
        });
        expect(createUserWorktree).not.toHaveBeenCalled();
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockBranchOps.getHeadCommit = undefined;
        mockWt.impl = undefined;
      }
    });

    it('500 when worktree creation fails without a typed code (R12-1)', async () => {
      // A genuine environment fault carries no code and stays a 500: the
      // merge-state 409 must not swallow real daemon failures.
      const bridge = fakeBridge();
      const daemonLog = fakeDaemonLog();
      const error = "Failed to capture the source checkout's dirty state: boom";
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        createUserWorktree: () =>
          Promise.resolve({
            success: false,
            error,
          }),
      });
      mockBranchOps.getHeadCommit = () => Promise.resolve('b'.repeat(40));

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ code: 'worktree_create_failed', error });
        expect(daemonLog.warn).toHaveBeenCalledWith(
          'worktree creation failed',
          {
            route: 'POST /session',
            workspaceCwd: WS_BOUND,
            slug: 'my-task',
            error,
          },
        );
        expect(bridge.calls).toHaveLength(0);
      } finally {
        mockBranchOps.getHeadCommit = undefined;
        mockWt.impl = undefined;
      }
    });

    it('persists the canonical worktree path returned by relocation', async () => {
      const createdPath = `${WS_BOUND}/.qwen/worktrees/my-task-link`;
      const canonicalPath = `${WS_BOUND}/.qwen/worktrees/my-task`;
      const bridge = fakeBridge({
        changeSessionCwdImpl: async (sessionId) => ({
          sessionId,
          previousCwd: WS_BOUND,
          newCwd: canonicalPath,
          warnings: [],
        }),
      });
      const createMarker = vi.fn().mockResolvedValue(undefined);
      const writeSidecar = vi.fn().mockResolvedValue(undefined);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: {
              path: createdPath,
              branch: 'worktree-my-task',
            },
          }),
      });
      mockWt.realpath = (candidate) =>
        candidate === createdPath ? canonicalPath : candidate;
      mockWt.createMarker = createMarker;
      mockWt.writeSidecar = writeSidecar;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(200);
        expect(res.body.worktree.path).toBe(canonicalPath);
        expect(bridge.changeSessionCwdCalls[0]?.path).toBe(createdPath);
        expect(createMarker).toHaveBeenCalledWith(canonicalPath, 'fake-0');
        expect(writeSidecar).toHaveBeenCalledWith(
          expect.stringMatching(/fake-0\.worktree\.json$/),
          expect.objectContaining({ worktreePath: canonicalPath }),
        );
      } finally {
        mockWt.createMarker = undefined;
        mockWt.writeSidecar = undefined;
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('authorizes both workspace and repository worktree roots on create', async () => {
      const repoRoot = path.resolve(path.sep, 'work');
      const worktreePath = path.join(repoRoot, '.qwen', 'worktrees', 'my-task');
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        getRepoTopLevel: () => Promise.resolve(repoRoot),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: {
              path: worktreePath,
              branch: 'worktree-my-task',
            },
          }),
      });
      mockWt.realpath = (p) => p;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(200);
        expect(bridge.changeSessionCwdCalls[0]?.allowedRoots).toEqual([
          path.join(WS_BOUND, '.qwen', 'worktrees'),
          path.join(repoRoot, '.qwen', 'worktrees'),
        ]);
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it.each([
      { removedSession: true, expectedRemoved: ['my-task'] },
      { removedSession: false, expectedRemoved: [] },
    ])(
      'only removes a worktree after relocation failure when session cleanup returns $removedSession',
      async ({ removedSession, expectedRemoved }) => {
        const removed: string[] = [];
        const bridge = fakeBridge({
          changeSessionCwdImpl: async () => {
            throw new Error('relocation outcome unknown');
          },
          killImpl: async () => removedSession,
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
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
          createUserWorktree: () =>
            Promise.resolve({
              success: true,
              worktree: {
                path: '/work/a/.qwen/worktrees/my-task',
                branch: 'worktree-my-task',
              },
            }),
          removeUserWorktree: (slug: string) => {
            removed.push(slug);
            return Promise.resolve();
          },
        });
        mockWt.realpath = (p) => p;

        try {
          const res = await request(app)
            .post('/session')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ worktree: { slug: 'my-task' } });

          expect(res.status).toBe(500);
          expect(res.body.code).toBe('worktree_relocate_failed');
          expect(bridge.killCalls).toEqual([
            {
              sessionId: 'fake-0',
              opts: { requireZeroAttaches: true },
            },
          ]);
          expect(removed).toEqual(expectedRemoved);
        } finally {
          mockWt.realpath = undefined;
          mockWt.impl = undefined;
        }
      },
    );

    it('removes the worktree when relocation finds the session already gone', async () => {
      const removed: string[] = [];
      const bridge = fakeBridge({
        changeSessionCwdImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
        killImpl: async () => false,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: {
              path: path.join(WS_BOUND, '.qwen', 'worktrees', 'my-task'),
              branch: 'worktree-my-task',
            },
          }),
        removeUserWorktree: (slug: string) => {
          removed.push(slug);
          return Promise.resolve();
        },
      });
      mockWt.realpath = (candidate) => candidate;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe('worktree_relocate_failed');
        expect(removed).toEqual(['my-task']);
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('fails closed when relocation reports a different canonical path', async () => {
      const removed: string[] = [];
      const bridge = fakeBridge({
        changeSessionCwdImpl: async (sessionId) => ({
          sessionId,
          previousCwd: WS_BOUND,
          newCwd: `${WS_BOUND}/.qwen/worktrees/other-task`,
          warnings: [],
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
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: {
              path: `${WS_BOUND}/.qwen/worktrees/my-task`,
              branch: 'worktree-my-task',
            },
          }),
        removeUserWorktree: (slug: string) => {
          removed.push(slug);
          return Promise.resolve();
        },
      });
      mockWt.realpath = (p) => p;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe('worktree_relocate_failed');
        expect(removed).toEqual(['my-task']);
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('initializes worktree sessions in one step when spawnOrAttach applies initialCwd', async () => {
      const createdPath = `${WS_BOUND}/.qwen/worktrees/one-step-link`;
      const canonicalPath = `${WS_BOUND}/.qwen/worktrees/one-step`;
      const changeSessionCwd = vi.fn();
      const bridge = fakeBridge({
        changeSessionCwdImpl: async (sessionId, req) => {
          changeSessionCwd(sessionId, req);
          return {
            sessionId,
            previousCwd: WS_BOUND,
            newCwd: canonicalPath,
            warnings: [],
          };
        },
      });
      const origSpawn = bridge.spawnOrAttach.bind(bridge);
      const spawnSpy = vi
        .spyOn(bridge, 'spawnOrAttach')
        .mockImplementation(async (req) => ({
          ...(await origSpawn(req)),
          currentCwd: canonicalPath,
        }));
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        getRepoTopLevel: () => Promise.resolve(WS_BOUND),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: {
              path: createdPath,
              branch: 'worktree-one-step',
            },
          }),
        removeUserWorktree: () => Promise.resolve(),
      });
      mockWt.realpath = (candidate) =>
        candidate === createdPath ? canonicalPath : candidate;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'one-step' } });

        expect(res.status).toBe(200);
        expect(res.body.worktree.path).toBe(canonicalPath);
        expect(res.body.currentCwd).toBe(canonicalPath);
        expect(changeSessionCwd).not.toHaveBeenCalled();
        expect(spawnSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            initialCwd: {
              path: createdPath,
              allowedRoots: [`${WS_BOUND}/.qwen/worktrees`],
            },
          }),
        );
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('overlaps bridge.preheat() with git worktree creation only when the workspace-control channel is cold', async () => {
      const canonicalPath = `${WS_BOUND}/.qwen/worktrees/cold-wt`;
      const order: string[] = [];
      let controlLive = false;
      let anyChannelLive = true;
      let releasePreheat!: () => void;
      const preheatPending = new Promise<void>((resolve) => {
        releasePreheat = resolve;
      });
      const bridge = fakeBridge();
      bridge.isWorkspaceControlLive = vi.fn(() => controlLive);
      vi.spyOn(bridge, 'isChannelLive').mockImplementation(
        () => anyChannelLive,
      );
      const preheatSpy = vi
        .spyOn(bridge, 'preheat')
        .mockImplementation(async () => {
          order.push('preheat-start');
          await preheatPending;
          order.push('preheat-done');
        });
      const origSpawn = bridge.spawnOrAttach.bind(bridge);
      vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => ({
        ...(await origSpawn(req)),
        currentCwd: canonicalPath,
      }));
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        getRepoTopLevel: () => Promise.resolve(WS_BOUND),
        createUserWorktree: async () => {
          order.push('createUserWorktree');
          releasePreheat();
          await Promise.resolve();
          return {
            success: true,
            worktree: { path: canonicalPath, branch: 'worktree-cold-wt' },
          };
        },
        removeUserWorktree: () => Promise.resolve(),
      });
      mockWt.realpath = (p) => p;

      try {
        // Paired bridge: Managed channel is live (`isChannelLive() === true`),
        // but workspace-control channel is cold (`isWorkspaceControlLive() === false`).
        // Preheat must still start and overlap with `createUserWorktree` (not serialize).
        const coldRes = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'cold-wt' } });
        expect(coldRes.status).toBe(200);
        expect(preheatSpy).toHaveBeenCalledTimes(1);
        expect(order).toEqual([
          'preheat-start',
          'createUserWorktree',
          'preheat-done',
        ]);

        controlLive = true;
        anyChannelLive = true;
        order.length = 0;
        const warmRes = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'warm-wt' } });
        expect(warmRes.status).toBe(200);
        expect(preheatSpy).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['createUserWorktree']);
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('retires a cold preheated channel when createUserWorktree fails before spawnOrAttach', async () => {
      const bridge = fakeBridge();
      let candidate:
        | { channelId: string; runtimeEpoch: number; lastUsedAt: number }
        | undefined;
      bridge.isWorkspaceControlLive = vi.fn(() => false);
      bridge.getIdleChannelCandidate = vi.fn(() => candidate);
      const reclaimSpy = vi.fn(async () => true);
      bridge.reclaimIdleChannel = reclaimSpy;
      vi.spyOn(bridge, 'preheat').mockImplementation(async () => {
        candidate = {
          channelId: 'preheated-legacy-1',
          runtimeEpoch: 1,
          lastUsedAt: 100,
        };
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        getRepoTopLevel: () => Promise.resolve(WS_BOUND),
        createUserWorktree: async () => ({
          success: false,
          code: 'worktree_merge_in_progress',
          error: 'merge in progress',
        }),
        removeUserWorktree: () => Promise.resolve(),
      });

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'fail-wt' } });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_merge_in_progress');
        await new Promise((r) => setTimeout(r, 0));
        expect(reclaimSpy).toHaveBeenCalledWith({
          channelId: 'preheated-legacy-1',
          runtimeEpoch: 1,
          lastUsedAt: 100,
        });
      } finally {
        mockWt.impl = undefined;
      }
    });

    it.each([
      {
        label: 'reports { success: false }',
        rejects: false,
        expectedError: 'Failed to remove worktree: index.lock held',
      },
      { label: 'rejects', rejects: true, expectedError: 'index.lock held' },
    ])(
      'names slug/path/branch when failed-spawn worktree removal $label',
      async ({ rejects, expectedError }) => {
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge();
        vi.spyOn(bridge, 'spawnOrAttach').mockRejectedValueOnce(
          new Error('spawn failed before dispatch'),
        );
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, daemonLog },
        );
        const wtPath = `${WS_BOUND}/.qwen/worktrees/orphan-wt`;
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
          getCurrentBranch: () => Promise.resolve('main'),
          getRepoTopLevel: () => Promise.resolve(WS_BOUND),
          createUserWorktree: () =>
            Promise.resolve({
              success: true,
              worktree: { path: wtPath, branch: 'worktree-orphan-wt' },
            }),
          // Both shapes: the service RESOLVES a failure object for git-level
          // failures, and a rejection is what a pre-swallowing `.catch` hides.
          removeUserWorktree: async () => {
            if (rejects) throw new Error('index.lock held');
            return {
              success: false,
              error: 'Failed to remove worktree: index.lock held',
            };
          },
        });
        mockWt.realpath = (p) => p;

        try {
          const res = await request(app)
            .post('/session')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ worktree: { slug: 'orphan-wt' } });
          expect(res.status).toBe(500);
          expect(daemonLog.warn).toHaveBeenCalledWith(
            'worktree removal failed during failed-spawn rollback',
            expect.objectContaining({
              slug: 'orphan-wt',
              path: wtPath,
              branch: 'worktree-orphan-wt',
              error: expectedError,
            }),
          );
        } finally {
          mockWt.realpath = undefined;
          mockWt.impl = undefined;
        }
      },
    );

    it.each([
      {
        label: 'a teardown settlement was registered',
        registerSettlement: true,
        expectedStatus: 500,
      },
      {
        label: 'the spawn completed and the request failed afterwards',
        registerSettlement: false,
        expectedStatus: 503,
      },
    ])(
      'does not retire the cold preheat when $label',
      async ({ registerSettlement, expectedStatus }) => {
        const bridge = fakeBridge();
        let candidate:
          | { channelId: string; runtimeEpoch: number; lastUsedAt: number }
          | undefined;
        bridge.isWorkspaceControlLive = vi.fn(() => false);
        bridge.getIdleChannelCandidate = vi.fn(() => candidate);
        const reclaimSpy = vi.fn(async () => true);
        bridge.reclaimIdleChannel = reclaimSpy;
        vi.spyOn(bridge, 'preheat').mockImplementation(async () => {
          candidate = {
            channelId: 'preheat-owned-1',
            runtimeEpoch: 1,
            lastUsedAt: 100,
          };
        });
        const canonicalPath = `${WS_BOUND}/.qwen/worktrees/owned-wt`;
        const generationGuard = createWorkspaceGenerationGuard();
        const origSpawn = bridge.spawnOrAttach.bind(bridge);
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
          if (registerSettlement) {
            // The pending empty-failure teardown owns this channel.
            req.onFailedSpawnTeardown?.(new Promise<boolean>(() => {}));
            throw new Error('newSession timed out');
          }
          // Spawn completes, then the post-spawn generation check throws into
          // the outer catch: `spawnCompleted` is true with no settlements, so
          // retirement must still not fire.
          const spawned = await origSpawn(req);
          generationGuard.close();
          return { ...spawned, currentCwd: canonicalPath };
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'owned-wt-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
          generationGuard,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { workspaceRegistry: createWorkspaceRegistry([runtime]) },
        );
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
          getCurrentBranch: () => Promise.resolve('main'),
          getRepoTopLevel: () => Promise.resolve(WS_BOUND),
          createUserWorktree: () =>
            Promise.resolve({
              success: true,
              worktree: { path: canonicalPath, branch: '' },
            }),
          removeUserWorktree: () => Promise.resolve({ success: true }),
        });
        mockWt.realpath = (p) => p;

        try {
          const res = await request(app)
            .post('/session')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ worktree: { slug: 'owned-wt' } });
          expect(res.status).toBe(expectedStatus);
          await new Promise((r) => setTimeout(r, 0));
          // Positive precondition: without a booted preheat and a reachable
          // idle candidate the reclaim assertion below holds vacuously.
          expect(bridge.preheat).toHaveBeenCalledTimes(1);
          expect(bridge.getIdleChannelCandidate).toHaveBeenCalled();
          expect(reclaimSpy).not.toHaveBeenCalled();
        } finally {
          mockWt.realpath = undefined;
          mockWt.impl = undefined;
        }
      },
    );

    it('retires the cold preheat when spawnOrAttach rejects at pre-dispatch admission without a teardown settlement', async () => {
      const removed: string[] = [];
      const bridge = fakeBridge();
      let candidate:
        | { channelId: string; runtimeEpoch: number; lastUsedAt: number }
        | undefined;
      bridge.isWorkspaceControlLive = vi.fn(() => false);
      bridge.getIdleChannelCandidate = vi.fn(() => candidate);
      const reclaimSpy = vi.fn(async () => true);
      bridge.reclaimIdleChannel = reclaimSpy;
      vi.spyOn(bridge, 'preheat').mockImplementation(async () => {
        candidate = {
          channelId: 'preheated-admission-1',
          runtimeEpoch: 1,
          lastUsedAt: 100,
        };
      });
      // assertFreshSessionAdmissionOpen rejects before doSpawn/ensureChannel
      // touches a channel, so no onFailedSpawnTeardown settlement is registered.
      vi.spyOn(bridge, 'spawnOrAttach').mockRejectedValueOnce(
        new Error('fresh session admission closed'),
      );
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const wtPath = `${WS_BOUND}/.qwen/worktrees/admission-wt`;
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        getRepoTopLevel: () => Promise.resolve(WS_BOUND),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: { path: wtPath, branch: '' },
          }),
        removeUserWorktree: (slug: string) => {
          removed.push(slug);
          return Promise.resolve();
        },
      });
      mockWt.realpath = (p) => p;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'admission-wt' } });
        expect(res.status).toBe(500);
        await new Promise((r) => setTimeout(r, 0));
        expect(reclaimSpy).toHaveBeenCalledWith({
          channelId: 'preheated-admission-1',
          runtimeEpoch: 1,
          lastUsedAt: 100,
        });
        expect(removed).toEqual(['admission-wt']);
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('defers failed-spawn worktree removal until onFailedSpawnTeardown settles and warns when inconclusive', async () => {
      const removed: string[] = [];
      const daemonLog = fakeDaemonLog();
      let resolveTeardown!: (closed: boolean) => void;
      const bridge = fakeBridge();
      vi.spyOn(bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
        req.onFailedSpawnTeardown?.(
          new Promise<boolean>((r) => {
            resolveTeardown = r;
          }),
        );
        throw new Error('newSession timed out');
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );
      const wtPath = `${WS_BOUND}/.qwen/worktrees/timeout-wt`;
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        getRepoTopLevel: () => Promise.resolve(WS_BOUND),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: { path: wtPath, branch: 'worktree-timeout-wt' },
          }),
        removeUserWorktree: (slug: string) => {
          removed.push(slug);
          return Promise.resolve();
        },
      });
      mockWt.realpath = (p) => p;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'timeout-wt' } });
        expect(res.status).toBe(500);
        // Must NOT remove while abandoned child teardown is still in flight.
        expect(removed).toEqual([]);

        resolveTeardown(true);
        await new Promise((r) => setTimeout(r, 0));
        expect(removed).toEqual(['timeout-wt']);

        // Second run: teardown is inconclusive -> preserve checkout and log warn.
        removed.length = 0;
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementationOnce(
          async (req) => {
            req.onFailedSpawnTeardown?.(Promise.resolve(false));
            throw new Error('newSession abandoned');
          },
        );
        const res2 = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'timeout-wt' } });
        expect(res2.status).toBe(500);
        await new Promise((r) => setTimeout(r, 0));
        expect(removed).toEqual([]);
        expect(daemonLog.warn).toHaveBeenCalledWith(
          expect.stringContaining('preserving worktree'),
          expect.objectContaining({
            slug: 'timeout-wt',
            path: wtPath,
            branch: 'worktree-timeout-wt',
          }),
        );
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });
  });
});
