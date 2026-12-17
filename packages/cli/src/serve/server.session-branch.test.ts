/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  execFileAsync,
  mockWt,
  mockBranchOps,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { existsSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { SessionService, Storage } from '@qwen-code/qwen-code-core';
import {
  SessionBusyError,
  SessionLimitExceededError,
  SessionNotFoundError,
  SessionResetPendingError,
} from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';

describe('createServeApp', () => {
  describe('POST /session/:id/branch', () => {
    it('forwards the carried overlay to the rollback when the bridge fails', async () => {
      const repo = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-carry-repo-'),
      );
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-carry-runtime-'),
      );
      const slug = 'branch-carry';
      const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
      try {
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
        await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], {
          cwd: repo,
        });
        await fsp.writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8');
        await execFileAsync('git', ['add', 'README.md'], { cwd: repo });
        await execFileAsync(
          'git',
          [
            '-c',
            'user.name=Qwen Test',
            '-c',
            'user.email=qwen@example.com',
            'commit',
            '-m',
            'base',
          ],
          { cwd: repo },
        );
        // The source checkout is dirty; the overlay the creation reports
        // must reach the rollback through the journal, or the rollback
        // refuses its own carried files and strands the worktree.
        await fsp.writeFile(path.join(repo, 'dirty.txt'), 'dirty\n', 'utf8');
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
        });
        const baseCommit = stdout.trim();
        mockBranchOps.getHeadCommit = async () => baseCommit;
        const removeCalls: unknown[][] = [];
        mockWt.impl = () => ({
          isGitRepository: async () => true,
          getRepoTopLevel: async () => repo,
          getCurrentBranch: async () => 'main',
          getUserWorktreePath: () => worktreePath,
          createUserWorktree: async () => {
            await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
            await execFileAsync(
              'git',
              ['worktree', 'add', '--detach', worktreePath, baseCommit],
              { cwd: repo },
            );
            return {
              success: true,
              worktree: { slug, path: worktreePath, branch: '' },
              carriedPaths: ['dirty.txt'],
            };
          },
          removePreparedUserWorktree: async (...args: unknown[]) => {
            removeCalls.push(args);
            // Honor the journal-advance callback, then reap the checkout.
            await (args[3] as () => Promise<void>)();
            await fsp.rm(worktreePath, { recursive: true, force: true });
            return { success: true };
          },
        });
        const bridge = fakeBridge({
          summaryImpl: (sessionId) => {
            if (sessionId !== 'source-session') {
              throw new SessionNotFoundError(sessionId);
            }
            return {
              sessionId,
              workspaceCwd: repo,
              createdAt: '2026-08-16T00:00:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
            };
          },
        });
        bridge.getSessionExecutionSnapshot = () => ({
          workspaceCwd: repo,
          effectiveCwd: repo,
        });
        // A settled pre-commit refusal: after mutation dispatch, only
        // settled failures run the prepared-worktree cleanup (a generic
        // error could mean the branch exists on the bridge).
        bridge.branchSession = vi
          .fn()
          .mockRejectedValue(new SessionBusyError('source-session'));
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'branch-worktree-primary',
          workspaceCwd: repo,
          sessionRuntimeBaseDir: runtimeDir,
          primary: true,
          bridge,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: repo },
          undefined,
          { workspaceRegistry: createWorkspaceRegistry([runtime]) },
        );

        const res = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug } });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('session_busy');
        expect(removeCalls).toHaveLength(1);
        // (slug, owner, base, onRemoved, branchOwned, carriedPaths): the
        // overlay must be forwarded, and the detached preparation owns no
        // branch.
        expect(removeCalls[0][0]).toBe(slug);
        expect(removeCalls[0][2]).toBe(baseCommit);
        expect(removeCalls[0][4]).toBe(false);
        expect(removeCalls[0][5]).toEqual(['dirty.txt']);
        expect(existsSync(worktreePath)).toBe(false);
        const chatsDir = path.join(
          new Storage(repo, runtimeDir).getProjectDir(),
          'chats',
        );
        expect(
          (await fsp.readdir(chatsDir)).filter((entry) =>
            entry.startsWith('.branch-worktree-'),
          ),
        ).toEqual([]);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        await fsp.rm(repo, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it('maps an in-progress merge to 409 on the branch-worktree route (R13-2)', async () => {
      const repo = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-merge-repo-'),
      );
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-merge-runtime-'),
      );
      const slug = 'branch-merge';
      const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
      try {
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
        await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], {
          cwd: repo,
        });
        await fsp.writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8');
        await execFileAsync('git', ['add', 'README.md'], { cwd: repo });
        await execFileAsync(
          'git',
          [
            '-c',
            'user.name=Qwen Test',
            '-c',
            'user.email=qwen@example.com',
            'commit',
            '-m',
            'base',
          ],
          { cwd: repo },
        );
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
        });
        const baseCommit = stdout.trim();
        mockBranchOps.getHeadCommit = async () => baseCommit;
        mockWt.impl = () => ({
          isGitRepository: async () => true,
          getRepoTopLevel: async () => repo,
          getCurrentBranch: async () => 'main',
          getUserWorktreePath: () => worktreePath,
          createUserWorktree: async () => ({
            success: false,
            code: 'worktree_merge_in_progress',
            error:
              'The workspace has an in-progress merge or rebase (unmerged files).',
          }),
          removePreparedUserWorktree: async (...args: unknown[]) => {
            await (args[3] as () => Promise<void>)();
            return { success: true };
          },
        });
        const bridge = fakeBridge({
          summaryImpl: (sessionId) => {
            if (sessionId !== 'source-session') {
              throw new SessionNotFoundError(sessionId);
            }
            return {
              sessionId,
              workspaceCwd: repo,
              createdAt: '2026-08-16T00:00:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
            };
          },
        });
        bridge.getSessionExecutionSnapshot = () => ({
          workspaceCwd: repo,
          effectiveCwd: repo,
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'branch-worktree-primary',
          workspaceCwd: repo,
          sessionRuntimeBaseDir: runtimeDir,
          primary: true,
          bridge,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: repo },
          undefined,
          { workspaceRegistry: createWorkspaceRegistry([runtime]) },
        );

        const res = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug } });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_merge_in_progress');
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        await fsp.rm(repo, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it('forwards the service refusal text on a 500 branch-worktree failure (round-9 M5)', async () => {
      const repo = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-500-repo-'),
      );
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-500-runtime-'),
      );
      const slug = 'branch-500';
      const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
      try {
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
        await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], {
          cwd: repo,
        });
        await fsp.writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8');
        await execFileAsync('git', ['add', 'README.md'], { cwd: repo });
        await execFileAsync(
          'git',
          [
            '-c',
            'user.name=Qwen Test',
            '-c',
            'user.email=qwen@example.com',
            'commit',
            '-m',
            'base',
          ],
          { cwd: repo },
        );
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
        });
        const baseCommit = stdout.trim();
        mockBranchOps.getHeadCommit = async () => baseCommit;
        // An uncoded environment fault: the route must forward the service's
        // refusal text, not a generic message (M5 pins the forwarding).
        const serviceError = 'disk full: cannot write object store';
        mockWt.impl = () => ({
          isGitRepository: async () => true,
          getRepoTopLevel: async () => repo,
          getCurrentBranch: async () => 'main',
          getUserWorktreePath: () => worktreePath,
          createUserWorktree: async () => ({
            success: false,
            error: serviceError,
          }),
          removePreparedUserWorktree: async (...args: unknown[]) => {
            await (args[3] as () => Promise<void>)();
            return { success: true };
          },
        });
        const bridge = fakeBridge({
          summaryImpl: (sessionId) => {
            if (sessionId !== 'source-session') {
              throw new SessionNotFoundError(sessionId);
            }
            return {
              sessionId,
              workspaceCwd: repo,
              createdAt: '2026-08-16T00:00:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
            };
          },
        });
        bridge.getSessionExecutionSnapshot = () => ({
          workspaceCwd: repo,
          effectiveCwd: repo,
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'branch-worktree-primary',
          workspaceCwd: repo,
          sessionRuntimeBaseDir: runtimeDir,
          primary: true,
          bridge,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: repo },
          undefined,
          { workspaceRegistry: createWorkspaceRegistry([runtime]) },
        );

        const res = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug } });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe('worktree_create_failed');
        expect(res.body.error).toBe(serviceError);
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        await fsp.rm(repo, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it('rejects an active source prompt before preparing a worktree', async () => {
      const branchSession = vi.fn();
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-08-16T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
        }),
      });
      bridge.branchSession = branchSession;
      const getSessionExecutionSnapshot = vi.fn();
      bridge.getSessionExecutionSnapshot = getSessionExecutionSnapshot;
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'branch-worktree-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
      });
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: createWorkspaceRegistry([runtime]),
      });

      const res = await request(app)
        .post('/session/session-A/branch')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ worktree: {} });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('branch_while_prompt_active');
      expect(branchSession).not.toHaveBeenCalled();
      expect(getSessionExecutionSnapshot).not.toHaveBeenCalled();
    });

    it('rejects an ephemeral agent slug before preparing a worktree', async () => {
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-08-16T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const branchSession = vi.fn();
      bridge.branchSession = branchSession;
      const getSessionExecutionSnapshot = vi.fn();
      bridge.getSessionExecutionSnapshot = getSessionExecutionSnapshot;
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'branch-worktree-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
      });
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: createWorkspaceRegistry([runtime]),
      });

      const res = await request(app)
        .post('/session/session-A/branch')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ worktree: { slug: 'agent-1234567' } });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('worktree_invalid_slug');
      expect(branchSession).not.toHaveBeenCalled();
      expect(getSessionExecutionSnapshot).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'source becomes busy',
        error: () => new SessionBusyError('source-session'),
        status: 409,
        code: 'session_busy',
      },
      {
        name: 'source transcript is empty',
        error: () =>
          Object.assign(new Error('Source session not found or empty'), {
            data: { errorKind: 'session_not_found' },
          }),
        status: 404,
        code: 'session_not_found',
      },
      {
        name: 'session capacity is full',
        error: () => new SessionLimitExceededError(1),
        status: 503,
        code: 'session_limit_exceeded',
      },
      {
        name: 'worktree reset is armed',
        error: () => new SessionResetPendingError('source-session'),
        status: 409,
        code: 'worktree_reset_active',
      },
    ])(
      'cleans a prepared worktree when the $name at dispatch',
      async ({ error, status, code }) => {
        const repo = await fsp.mkdtemp(
          path.join(os.tmpdir(), 'qwen-branch-busy-repo-'),
        );
        const runtimeDir = await fsp.mkdtemp(
          path.join(os.tmpdir(), 'qwen-branch-busy-runtime-'),
        );
        const slug = 'busy-race';
        const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
        const worktreeBranch = `worktree-${slug}`;
        try {
          await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
          await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], {
            cwd: repo,
          });
          await execFileAsync(
            'git',
            [
              'config',
              'core.hooksPath',
              path.join(repo, '.git', 'empty-hooks'),
            ],
            { cwd: repo },
          );
          await fsp.writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8');
          await execFileAsync('git', ['add', 'README.md'], { cwd: repo });
          await execFileAsync(
            'git',
            [
              '-c',
              'user.name=Qwen Test',
              '-c',
              'user.email=qwen@example.com',
              'commit',
              '-m',
              'base',
            ],
            { cwd: repo },
          );
          const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
            cwd: repo,
          });
          const baseCommit = stdout.trim();
          mockBranchOps.getHeadCommit = async () => baseCommit;
          mockWt.impl = () => ({
            isGitRepository: async () => true,
            getRepoTopLevel: async () => repo,
            getCurrentBranch: async () => 'main',
            getUserWorktreePath: () => worktreePath,
            createUserWorktree: async () => {
              await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
              await execFileAsync(
                'git',
                [
                  'worktree',
                  'add',
                  '-b',
                  worktreeBranch,
                  worktreePath,
                  baseCommit,
                ],
                { cwd: repo },
              );
              return {
                success: true,
                worktree: { slug, path: worktreePath, branch: worktreeBranch },
              };
            },
            removePreparedUserWorktree: async (
              _slug: string,
              _owner: string,
              _base: string,
              onRemoved?: () => Promise<void>,
            ) => {
              await execFileAsync('git', ['worktree', 'remove', worktreePath], {
                cwd: repo,
              });
              await onRemoved?.();
              await execFileAsync('git', ['branch', '-d', worktreeBranch], {
                cwd: repo,
              });
              return { success: true };
            },
          });
          const bridge = fakeBridge({
            summaryImpl: (sessionId) => {
              if (sessionId !== 'source-session') {
                throw new SessionNotFoundError(sessionId);
              }
              return {
                sessionId,
                workspaceCwd: repo,
                createdAt: '2026-08-16T00:00:00.000Z',
                clientCount: 1,
                hasActivePrompt: false,
              };
            },
          });
          bridge.getSessionExecutionSnapshot = () => ({
            workspaceCwd: repo,
            effectiveCwd: repo,
          });
          bridge.branchSession = vi.fn(async () => {
            throw error();
          });
          const runtime = makeWorkspaceRuntimeForTest({
            workspaceId: 'branch-worktree-primary',
            workspaceCwd: repo,
            sessionRuntimeBaseDir: runtimeDir,
            primary: true,
            bridge,
          });
          const app = createServeApp(
            { ...baseOpts, workspace: repo },
            undefined,
            { workspaceRegistry: createWorkspaceRegistry([runtime]) },
          );

          const res = await request(app)
            .post('/session/source-session/branch')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ worktree: { slug } });

          expect(res.status).toBe(status);
          expect(res.body.code).toBe(code);
          expect(existsSync(worktreePath)).toBe(false);
          const chatsDir = path.join(
            new Storage(repo, runtimeDir).getProjectDir(),
            'chats',
          );
          expect(
            (await fsp.readdir(chatsDir)).filter(
              (entry) =>
                entry.startsWith('.branch-worktree-') ||
                entry.endsWith('.worktree.json'),
            ),
          ).toEqual([]);
        } finally {
          mockWt.impl = undefined;
          mockBranchOps.getHeadCommit = undefined;
          await fsp.rm(repo, { recursive: true, force: true });
          await fsp.rm(runtimeDir, { recursive: true, force: true });
        }
      },
    );

    it('forwards the durable checkpoint id to the bridge', async () => {
      const bridge = fakeBridge();
      const atRecordId = '11111111-1111-4111-8111-111111111111';
      const branchSession = vi.fn(async () => ({
        sessionId: 'branch-session',
        displayName: 'Branch',
        forkedFrom: { sessionId: 'session-A', displayName: 'Source' },
      }));
      bridge.branchSession = branchSession;
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/branch')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ atRecordId });

      expect(res.status).toBe(201);
      expect(branchSession).toHaveBeenCalledWith(
        'session-A',
        { name: undefined, atRecordId },
        { clientId: undefined },
      );
    });

    it('records the branch point on a current-checkout branched session (R5-1)', async () => {
      // A no-worktree branch session has no sidecar to restore a start commit
      // from; the route must capture the workspace HEAD at creation and record
      // it on the new live entry, or the change overview's commit fallback is
      // suppressed permanently.
      const bridge = fakeBridge();
      bridge.branchSession = vi.fn(async () => ({
        sessionId: 'branch-session',
        displayName: 'Branch',
        forkedFrom: { sessionId: 'session-A', displayName: 'Source' },
      }));
      const setSessionBaseCommit = vi.fn();
      bridge.setSessionBaseCommit = setSessionBaseCommit;
      mockBranchOps.getHeadCommit = () => Promise.resolve('branchbase123');
      const app = createServeApp(baseOpts, undefined, { bridge });

      try {
        const res = await request(app)
          .post('/session/session-A/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ name: 'feat' });

        expect(res.status).toBe(201);
        expect(setSessionBaseCommit).toHaveBeenCalledWith(
          'branch-session',
          'branchbase123',
        );
      } finally {
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('persists the checkpoint branch point and re-applies it on restore (R8-2)', async () => {
      // A checkpoint branch (atRecordId) is persist-only: no live entry exists
      // at branch time, so the route cannot setSessionBaseCommit there. The
      // branch point must ride a sidecar and be re-applied when the session is
      // restored, or its commit fallback is suppressed for life.
      const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'r82-ws-'));
      const runtimeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'r82-rt-'));
      const bridge = fakeBridge();
      bridge.branchSession = vi.fn(async () => ({
        sessionId: 'checkpoint-session',
        displayName: 'Checkpoint branch',
        forkedFrom: { sessionId: 'source-session', displayName: 'Source' },
      }));
      const setSessionBaseCommit = vi.fn();
      bridge.setSessionBaseCommit = setSessionBaseCommit;
      // Distinct SHAs: the branch point is 'c…', any later HEAD read is 'd…'.
      // The restore must re-apply the sidecar's 'c…', not a fresh capture.
      let headReads = 0;
      mockBranchOps.getHeadCommit = () =>
        Promise.resolve((headReads++ === 0 ? 'c' : 'd').repeat(40));
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'r82-primary',
        workspaceCwd: workspace,
        sessionRuntimeBaseDir: runtimeDir,
        primary: true,
        bridge,
      });
      const app = createServeApp({ ...baseOpts, workspace }, undefined, {
        workspaceRegistry: createWorkspaceRegistry([runtime]),
      });

      try {
        const branched = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ atRecordId: '11111111-1111-4111-8111-111111111111' });
        expect(branched.status).toBe(201);
        // Persist-only: no live entry, so nothing is set at branch time.
        expect(setSessionBaseCommit).not.toHaveBeenCalled();

        const loaded = await request(app)
          .post('/session/checkpoint-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});
        expect(loaded.status).toBe(200);
        expect(setSessionBaseCommit).toHaveBeenCalledWith(
          'checkpoint-session',
          'c'.repeat(40),
        );
      } finally {
        mockBranchOps.getHeadCommit = undefined;
        await fsp.rm(workspace, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it('returns 409 when the checkpoint is no longer active', async () => {
      const bridge = fakeBridge();
      bridge.branchSession = vi.fn(async () => {
        throw Object.assign(new Error('Invalid or inactive branch point'), {
          data: { errorKind: 'branch_point_invalid' },
        });
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/branch')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ atRecordId: '11111111-1111-4111-8111-111111111111' });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'branch_point_invalid',
        errorKind: 'branch_point_invalid',
      });
    });

    it('rejects a non-string checkpoint id before calling the bridge', async () => {
      const bridge = fakeBridge();
      const branchSession = vi.fn();
      bridge.branchSession = branchSession;
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/branch')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ atRecordId: 42 });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('branch_point_invalid');
      expect(branchSession).not.toHaveBeenCalled();
    });

    it('returns a committed branch even if the runtime generation closes afterward', async () => {
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-cleanup-'),
      );
      const staleBranchId = '550e8400-e29b-41d4-a716-446655440125';
      const chatsDir = path.join(
        new Storage(WS_BOUND, runtimeDir).getProjectDir(),
        'chats',
      );
      await fsp.mkdir(chatsDir, { recursive: true });
      await fsp.writeFile(
        path.join(chatsDir, `${staleBranchId}.jsonl`),
        `${JSON.stringify({
          uuid: `${staleBranchId}-user-1`,
          parentUuid: null,
          sessionId: staleBranchId,
          timestamp: '2026-07-29T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: WS_BOUND,
        })}\n`,
        'utf8',
      );
      const generationGuard = createWorkspaceGenerationGuard();
      const bridge = fakeBridge();
      bridge.branchSession = vi.fn(async (sessionId) => {
        generationGuard.close();
        return {
          sessionId: staleBranchId,
          workspaceCwd: WS_BOUND,
          attached: false,
          clientId: 'branch-client',
          state: {},
          displayName: 'Stale branch',
          forkedFrom: { sessionId, displayName: 'Source' },
        };
      });
      const killSpy = vi.spyOn(bridge, 'killSession').mockResolvedValue(true);
      const removeSpy = vi
        .spyOn(SessionService.prototype, 'removeSession')
        .mockResolvedValue();
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'branch-primary',
        workspaceCwd: WS_BOUND,
        sessionRuntimeBaseDir: runtimeDir,
        primary: true,
        bridge,
        generationGuard,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: createWorkspaceRegistry([runtime]) },
      );

      try {
        const res = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});

        expect(res.status).toBe(201);
        expect(res.body.sessionId).toBe(staleBranchId);
        expect(res.body.clientId).toBe('branch-client');
        expect(killSpy).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        removeSpy.mockRestore();
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it('redacts skill bodies from the branch response replay arrays (#9234)', async () => {
      const commandsEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'branched-session',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'help', description: 'Help' }],
            _meta: {
              availableSkills: ['bugfix'],
              availableSkillDetails: [
                { name: 'bugfix', body: 'x'.repeat(600_000) },
              ],
            },
          },
        },
      } satisfies BridgeEvent;
      const bridge = fakeBridge();
      bridge.branchSession = vi.fn(async (sessionId) => ({
        sessionId: 'branched-session',
        workspaceCwd: WS_BOUND,
        attached: false,
        clientId: 'client-branch',
        state: {},
        displayName: 'Branched',
        forkedFrom: { sessionId, displayName: 'Source' },
        compactedReplay: [commandsEvent],
      }));
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'branch-redaction',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
        generationGuard: createWorkspaceGenerationGuard(),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: createWorkspaceRegistry([runtime]) },
      );

      const res = await request(app)
        .post('/session/source-session/branch')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(201);
      const replay = res.body.compactedReplay as Array<{
        data: { update: Record<string, unknown> };
      }>;
      const update = replay[0]!.data.update;
      expect(update['sessionUpdate']).toBe('available_commands_update');
      expect(update['availableCommands']).toEqual([
        { name: 'help', description: 'Help' },
      ]);
      const meta = update['_meta'] as Record<string, unknown>;
      expect(meta['availableSkills']).toEqual(['bugfix']);
      expect(meta).not.toHaveProperty('availableSkillDetails');
      expect(JSON.stringify(res.body)).not.toContain('x'.repeat(64));
    });
  });
});
