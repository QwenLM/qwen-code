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
  expectReleaseRecord,
  fakeDaemonLog,
} from './__tests__/server-test-fixture.js';
import { existsSync, promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionBusyError,
  SessionLimitExceededError,
  SessionNotFoundError,
  SessionResetPendingError,
  SystemOverloadedError,
} from './acp-session-bridge.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';
import type { AddressInfo } from 'node:net';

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

    it('rejects an active shell request before preparing a worktree', async () => {
      const branchSession = vi.fn();
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-08-16T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          hasActiveSideRequest: true,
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

describe('createServeApp session branch worktree isolation', () => {
  describe('POST /session/:id/branch', () => {
    it('publishes and activates a branch inside a new managed worktree', async () => {
      const repo = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-repo-'),
      );
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-runtime-'),
      );
      const slug = 'branch-test';
      const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
      try {
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
        await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], {
          cwd: repo,
        });
        await execFileAsync(
          'git',
          ['config', 'core.hooksPath', path.join(repo, '.git', 'empty-hooks')],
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
        const createWorktreeCalls: unknown[][] = [];
        mockWt.impl = () => ({
          isGitRepository: async () => true,
          getRepoTopLevel: async () => repo,
          getCurrentBranch: async () => 'main',
          getUserWorktreePath: () => worktreePath,
          // Mirror the real detached contract: createUserWorktree returns
          // branch:'' when detached, never the slug-derived name.
          createUserWorktree: async (...args: unknown[]) => {
            createWorktreeCalls.push(args);
            await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
            await execFileAsync(
              'git',
              ['worktree', 'add', '--detach', worktreePath, baseCommit],
              { cwd: repo },
            );
            return {
              success: true,
              worktree: { slug, path: worktreePath, branch: '' },
            };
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
          loadImpl: async (req) => ({
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'client-worktree-branch',
            state: {},
            hasActivePrompt: false,
            compactedReplay: [
              {
                id: 1,
                v: 1,
                type: 'session_update',
                data: {
                  sessionId: req.sessionId,
                  update: {
                    sessionUpdate: 'available_commands_update',
                    availableCommands: [],
                    _meta: {
                      availableSkills: ['review'],
                      availableSkillDetails: [
                        { name: 'review', body: 'private skill body' },
                      ],
                    },
                  },
                },
              },
            ],
          }),
        });
        bridge.getSessionExecutionSnapshot = () => ({
          workspaceCwd: repo,
          effectiveCwd: repo,
        });
        const branchSession = vi.fn(
          async (
            _sourceSessionId: string,
            branchRequest: { targetSessionId?: string },
          ) => ({
            sessionId: branchRequest.targetSessionId!,
            displayName: 'Worktree branch',
            forkedFrom: {
              sessionId: 'source-session',
              displayName: 'Source',
            },
            sourceWarnings: ['Session sources could not be copied.'],
          }),
        );
        bridge.branchSession = branchSession;
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'branch-worktree-primary',
          workspaceCwd: repo,
          sessionRuntimeBaseDir: runtimeDir,
          primary: true,
          bridge,
        });
        const daemonLog = fakeDaemonLog();
        const app = createServeApp(
          { ...baseOpts, workspace: repo },
          undefined,
          { workspaceRegistry: createWorkspaceRegistry([runtime]), daemonLog },
        );

        const res = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug } });

        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
          sessionId: expect.any(String),
          workspaceCwd: repo,
          currentCwd: worktreePath,
          // baseBranch must ride the live meta too, so the base-branch
          // exclusion matches what the sidecar restores after restart (R9-1).
          worktree: {
            slug,
            path: worktreePath,
            branch: '',
            baseBranch: 'main',
          },
        });
        // The dirty capture must target the session's own checkout, not
        // the placement root; dropping dirtyStateSource silently captures
        // the main checkout's edits for a session living elsewhere. The
        // route realpaths the field, so mirror that here (macOS tmpdir is
        // symlinked: /var → /private/var).
        expect(createWorktreeCalls[0]).toEqual([
          slug,
          baseCommit,
          expect.objectContaining({
            carryDirtyState: true,
            detached: true,
            dirtyStateSource: realpathSync(repo),
            // The branch route persists carriedPaths in the journal, so it
            // bounds the carry (CARRIED_PATHS_MAX_BYTES = 32 KiB).
            maxCarriedPathsBytes: 32 * 1024,
          }),
        ]);
        expect(res.body.sourceWarnings).toEqual([
          'Session sources could not be copied.',
        ]);
        expect(JSON.stringify(res.body)).not.toContain('private skill body');
        expect(
          res.body.compactedReplay[0].data.update._meta.availableSkills,
        ).toEqual(['review']);
        expect(branchSession).toHaveBeenCalledWith(
          'source-session',
          expect.objectContaining({
            targetSessionId: res.body.sessionId,
            persistOnly: true,
          }),
          { clientId: undefined },
        );
        expect(
          await fsp.readFile(path.join(worktreePath, '.qwen-session'), 'utf8'),
        ).toBe(res.body.sessionId);
        const chatsDir = path.join(
          new Storage(repo, runtimeDir).getProjectDir(),
          'chats',
        );
        const sidecarPath = path.join(
          chatsDir,
          `${res.body.sessionId}.worktree.json`,
        );
        expect(existsSync(sidecarPath)).toBe(true);
        // The detached convention: the sidecar must record '', not the
        // slug-derived branch — a named record would surface much later as
        // a permanent 409 worktree_branch_mismatch on handoff. worktreeBase
        // records the creation base (here equal to the repo top's HEAD).
        expect(
          JSON.parse(await fsp.readFile(sidecarPath, 'utf8')),
        ).toMatchObject({
          workspaceCwd: repo,
          carriedFrom: realpathSync(repo),
          worktreeBranch: '',
          originalHeadCommit: baseCommit,
          worktreeBase: baseCommit,
        });
        expect(
          existsSync(
            path.join(chatsDir, `.branch-worktree-${res.body.sessionId}.json`),
          ),
        ).toBe(false);

        const duplicate = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug } });
        expect(duplicate.status).toBe(500);
        expect(duplicate.body.code).toBe('worktree_create_failed');
        expect(daemonLog.warn).toHaveBeenCalledWith(
          'worktree creation failed',
          {
            route: 'POST /session/:id/branch',
            workspaceCwd: repo,
            slug,
            error: 'Failed to create worktree',
            cause: 'Worktree path already exists',
          },
        );
        expect(
          await fsp.readFile(path.join(worktreePath, '.qwen-session'), 'utf8'),
        ).toBe(res.body.sessionId);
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

    it('rejects the branch when the session checkout changes before the ownership lock', async () => {
      const repo = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-stale-repo-'),
      );
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-stale-runtime-'),
      );
      const slug = 'branch-stale';
      try {
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
        await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], {
          cwd: repo,
        });
        await execFileAsync(
          'git',
          ['config', 'core.hooksPath', path.join(repo, '.git', 'empty-hooks')],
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
        const createUserWorktree = vi.fn();
        mockWt.impl = () => ({
          isGitRepository: async () => true,
          getRepoTopLevel: async () => repo,
          getCurrentBranch: async () => 'main',
          getUserWorktreePath: () =>
            path.join(repo, '.qwen', 'worktrees', slug),
          createUserWorktree,
        });
        let snapshotCalls = 0;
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
        bridge.getSessionExecutionSnapshot = () => {
          snapshotCalls += 1;
          return snapshotCalls === 1
            ? { workspaceCwd: repo, effectiveCwd: repo }
            : {
                workspaceCwd: repo,
                effectiveCwd: path.join(repo, 'missing-checkout'),
              };
        };
        const branchSession = vi.fn();
        bridge.branchSession = branchSession;
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'branch-worktree-stale',
          workspaceCwd: repo,
          sessionRuntimeBaseDir: runtimeDir,
          primary: true,
          bridge,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: repo },
          undefined,
          {
            workspaceRegistry: createWorkspaceRegistry([runtime]),
            daemonLog: fakeDaemonLog(),
          },
        );

        const res = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug } });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('worktree_base_checkout_unsupported');
        expect(createUserWorktree).not.toHaveBeenCalled();
        expect(branchSession).not.toHaveBeenCalled();
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        await fsp.rm(repo, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it.each([{ attached: false }, { attached: true }])(
      'reaps the restored branch session (attached=$attached) when the caller disconnects mid-branch',
      async ({ attached }) => {
        // Pins the branch route's restore-cleanup guard (releaseRestored).
        // `!res.writable` never flipped, so the restored child stayed resident
        // with no client holding its id. An already-attached caller is detached
        // instead of killed. The later live-branch guards are a different
        // sub-path and are not exercised by this fixture.
        const repo = await fsp.mkdtemp(
          path.join(os.tmpdir(), 'qwen-branch-disc-repo-'),
        );
        const runtimeDir = await fsp.mkdtemp(
          path.join(os.tmpdir(), 'qwen-branch-disc-runtime-'),
        );
        const daemonLog = fakeDaemonLog();
        const slug = 'branch-disc';
        const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
        let branchStarted!: () => void;
        const started = new Promise<void>((r) => {
          branchStarted = r;
        });
        let releaseBranch!: () => void;
        const gate = new Promise<void>((r) => {
          releaseBranch = r;
        });
        let branchedId: string | undefined;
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
          mockBranchOps.getHeadCommit = async () => stdout.trim();
          mockWt.impl = () => ({
            isGitRepository: async () => true,
            getRepoTopLevel: async () => repo,
            getCurrentBranch: async () => 'main',
            getUserWorktreePath: () => worktreePath,
            createUserWorktree: async () => {
              await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
              await execFileAsync(
                'git',
                ['worktree', 'add', '--detach', worktreePath, stdout.trim()],
                { cwd: repo },
              );
              return {
                success: true,
                worktree: { slug, path: worktreePath, branch: '' },
              };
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
            // The worktree branch is persist-only, so the entry the guard
            // releases comes from the cold load that follows it.
            loadImpl: async (req) => ({
              sessionId: req.sessionId,
              workspaceCwd: req.workspaceCwd,
              attached,
              clientId: req.clientId ?? 'branch-client',
              state: {},
              hasActivePrompt: false,
            }),
          });
          bridge.getSessionExecutionSnapshot = () => ({
            workspaceCwd: repo,
            effectiveCwd: repo,
          });
          bridge.branchSession = vi.fn(
            async (
              _sourceSessionId: string,
              branchRequest: { targetSessionId?: string },
            ) => {
              branchedId = branchRequest.targetSessionId;
              branchStarted();
              await gate;
              return {
                sessionId: branchRequest.targetSessionId!,
                displayName: 'Worktree branch',
                forkedFrom: {
                  sessionId: 'source-session',
                  displayName: 'Source',
                },
              };
            },
          );
          const runtime = makeWorkspaceRuntimeForTest({
            workspaceId: 'branch-disc-primary',
            workspaceCwd: repo,
            sessionRuntimeBaseDir: runtimeDir,
            primary: true,
            bridge,
          });
          const app = createServeApp(
            { ...baseOpts, workspace: repo },
            undefined,
            {
              workspaceRegistry: createWorkspaceRegistry([runtime]),
              daemonLog,
            },
          );
          const server = app.listen(0, '127.0.0.1');
          await new Promise<void>((resolve) =>
            server.once('listening', resolve),
          );
          const port = (server.address() as AddressInfo).port;
          let responseClosed!: () => void;
          const closed = new Promise<void>((r) => {
            responseClosed = r;
          });
          server.on('request', (_req, res) => {
            res.once('close', () => responseClosed());
          });

          try {
            const http = await import('node:http');
            const body = JSON.stringify({ worktree: { slug } });
            const httpReq = http.request({
              host: '127.0.0.1',
              port,
              method: 'POST',
              path: '/session/source-session/branch',
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
                host: `127.0.0.1:${baseOpts.port}`,
              },
            });
            httpReq.on('error', () => {});
            httpReq.write(body);
            httpReq.end();
            await started;
            httpReq.destroy();
            await closed;
            releaseBranch();
            if (attached) {
              await vi.waitFor(() =>
                expect(bridge.detachCalls.map((c) => c.sessionId)).toContain(
                  branchedId,
                ),
              );
              expect(bridge.killCalls).toEqual([]);
            } else {
              await vi.waitFor(() =>
                expect(bridge.killCalls.map((c) => c.sessionId)).toContain(
                  branchedId,
                ),
              );
              expect(bridge.detachCalls).toEqual([]);
            }
            const outcome = attached ? 'detached' : 'removed';
            await vi.waitFor(() =>
              expectReleaseRecord(
                daemonLog,
                attached
                  ? 'branch restore detached (caller disconnected)'
                  : 'branch restore reaped (caller disconnected)',
                { sessionId: branchedId, outcome },
                outcome,
              ),
            );
          } finally {
            releaseBranch();
            await new Promise((resolve) => server.close(resolve));
          }
        } finally {
          mockBranchOps.getHeadCommit = undefined;
          mockWt.impl = undefined;
          await fsp.rm(repo, { recursive: true, force: true });
          await fsp.rm(runtimeDir, { recursive: true, force: true });
        }
      },
    );

    it.each([{ disconnect: true }, { disconnect: false }])(
      'writes the checkpoint branch response only for a caller still there (disconnect=$disconnect)',
      async ({ disconnect }) => {
        // Pins the shared pre-response return, which a checkpoint branch
        // reaches because it has no live entry to release. Writing the 201 to
        // a closed socket would throw EPIPE through Express's error handler.
        // The connected arm is the positive control: same fixture, same gate,
        // and the response IS written, so the empty expectation is not vacuous.
        let branchStarted!: () => void;
        const started = new Promise<void>((r) => {
          branchStarted = r;
        });
        let releaseBranch!: () => void;
        const gate = new Promise<void>((r) => {
          releaseBranch = r;
        });
        const bridge = fakeBridge();
        bridge.branchSession = vi.fn(async () => {
          branchStarted();
          await gate;
          return { sessionId: 'checkpoint-branch', state: {} };
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'checkpoint-branch-disconnect',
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
        const server = app.listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const port = (server.address() as AddressInfo).port;
        let responseClosed!: () => void;
        const closed = new Promise<void>((r) => {
          responseClosed = r;
        });
        const jsonCalls: unknown[] = [];
        server.on('request', (_req, res) => {
          const json = res.json.bind(res);
          res.json = (payload: unknown) => {
            jsonCalls.push(payload);
            return json(payload);
          };
          res.once('close', () => responseClosed());
        });

        try {
          const http = await import('node:http');
          const body = JSON.stringify({ atRecordId: 'record-7' });
          const httpReq = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/session/source-session/branch',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              host: `127.0.0.1:${baseOpts.port}`,
            },
          });
          httpReq.on('error', () => {});
          const responded = new Promise<number>((resolve) => {
            httpReq.on('response', (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            });
          });
          httpReq.write(body);
          httpReq.end();
          await started;
          if (disconnect) {
            httpReq.destroy();
            await closed;
          }
          releaseBranch();
          if (disconnect) {
            // Nothing observable follows the guard, so settle the handler
            // before asserting the write never happened.
            await new Promise((resolve) => setTimeout(resolve, 25));
            expect(jsonCalls).toEqual([]);
          } else {
            expect(await responded).toBe(201);
            expect(jsonCalls).toHaveLength(1);
          }
          expect(bridge.killCalls).toEqual([]);
        } finally {
          releaseBranch();
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );

    it.each([
      { label: 'fresh child', attached: false, kill: 'removed' },
      { label: 'adopted mid-window', attached: false, kill: 'kept' },
      { label: 'kill refused', attached: false, kill: 'failed' },
      { label: 'attached caller', attached: true, kill: 'removed' },
    ] as const)(
      'reaps the live branch session ($label) when the caller disconnects mid-branch',
      async ({ attached, kill }) => {
        // Pins the live-branch guard, a different site from the restore
        // cleanup above: no worktree is requested, so the fork is a live
        // conversation the route must release itself. The outcome line has
        // to name what actually happened — a refused kill is not a reap.
        let branchStarted!: () => void;
        const started = new Promise<void>((r) => {
          branchStarted = r;
        });
        let releaseBranch!: () => void;
        const gate = new Promise<void>((r) => {
          releaseBranch = r;
        });
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
          killImpl: async () => {
            if (kill === 'failed') throw new Error('bridge refused the kill');
            return kill === 'removed';
          },
        });
        bridge.branchSession = vi.fn(async (sourceSessionId: string) => {
          branchStarted();
          await gate;
          return {
            sessionId: 'live-branch-disconnected',
            workspaceCwd: WS_BOUND,
            attached,
            clientId: 'client-branch',
            state: {},
            displayName: 'Branched',
            forkedFrom: { sessionId: sourceSessionId, displayName: 'Source' },
          };
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'live-branch-disconnect',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
          generationGuard: createWorkspaceGenerationGuard(),
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { workspaceRegistry: createWorkspaceRegistry([runtime]), daemonLog },
        );
        const server = app.listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const port = (server.address() as AddressInfo).port;
        let responseClosed!: () => void;
        const closed = new Promise<void>((r) => {
          responseClosed = r;
        });
        server.on('request', (_req, res) => {
          res.once('close', () => responseClosed());
        });

        try {
          const http = await import('node:http');
          const body = JSON.stringify({});
          const httpReq = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/session/source-session/branch',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              host: `127.0.0.1:${baseOpts.port}`,
            },
          });
          httpReq.on('error', () => {});
          httpReq.write(body);
          httpReq.end();
          await started;
          httpReq.destroy();
          await closed;
          releaseBranch();
          if (attached) {
            await vi.waitFor(() =>
              expect(bridge.detachCalls.map((c) => c.sessionId)).toContain(
                'live-branch-disconnected',
              ),
            );
            expect(bridge.killCalls).toEqual([]);
          } else {
            await vi.waitFor(() =>
              expect(bridge.killCalls).toEqual([
                {
                  sessionId: 'live-branch-disconnected',
                  opts: { requireZeroAttaches: true },
                },
              ]),
            );
          }
          const outcome = attached ? 'detached' : kill;
          await vi.waitFor(() =>
            expectReleaseRecord(
              daemonLog,
              {
                removed: 'branch session reaped (caller disconnected)',
                kept: 'branch session kept (caller disconnected)',
                detached: 'branch session detached (caller disconnected)',
                failed: 'branch session release failed',
              }[outcome],
              outcome === 'kept'
                ? {
                    sessionId: 'live-branch-disconnected',
                    outcome,
                    clientCount: undefined,
                  }
                : { sessionId: 'live-branch-disconnected', outcome },
              outcome,
            ),
          );
        } finally {
          releaseBranch();
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );

    it('refuses a worktree branch with 503 system_overloaded before creating a worktree or committing when overloaded', async () => {
      const repo = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-overload-pre-'),
      );
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-overload-rt-'),
      );
      const slug = 'overload-pre';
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
        const createUserWorktree = vi.fn();
        mockWt.impl = () => ({
          isGitRepository: async () => true,
          getRepoTopLevel: async () => repo,
          getCurrentBranch: async () => 'main',
          getUserWorktreePath: () => worktreePath,
          createUserWorktree,
        });
        const branchSession = vi.fn();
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
        bridge.branchSession = branchSession;
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'branch-overload-pre',
          workspaceCwd: repo,
          sessionRuntimeBaseDir: runtimeDir,
          primary: true,
          bridge,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: repo },
          undefined,
          {
            workspaceRegistry: createWorkspaceRegistry([runtime]),
            getLoadAdmissionSnapshot: () => ({
              enabled: true,
              overloaded: true,
              reason: 'cpu_load',
              loadRatio: 2.6,
              eventLoopLagP99Ms: 18,
              sampledAtMs: 1_000,
            }),
          },
        );

        const res = await request(app)
          .post('/session/source-session/branch')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug } });

        expect(res.status).toBe(503);
        expect(res.headers['retry-after']).toBe('15');
        expect(res.body).toMatchObject({
          code: 'system_overloaded',
          reason: 'cpu_load',
          loadRatio: 2.6,
          eventLoopLagP99Ms: 18,
        });
        expect(createUserWorktree).not.toHaveBeenCalled();
        expect(branchSession).not.toHaveBeenCalled();
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        await fsp.rm(repo, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it('preserves 503 system_overloaded when loadSession refuses after worktree branch publication', async () => {
      const repo = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-overload-race-'),
      );
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-overload-race-rt-'),
      );
      const slug = 'overload-race';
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
            };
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
          loadImpl: async () => {
            throw new SystemOverloadedError('cpu_load', 2.8, 30);
          },
        });
        bridge.getSessionExecutionSnapshot = () => ({
          workspaceCwd: repo,
          effectiveCwd: repo,
        });
        bridge.branchSession = vi.fn(async (_src, req) => ({
          sessionId: req.targetSessionId!,
          workspaceCwd: repo,
          displayName: 'Branched',
          forkedFrom: 'source-session',
        })) as unknown as AcpSessionBridge['branchSession'];
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'branch-overload-race',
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

        expect(res.status).toBe(503);
        expect(res.headers['retry-after']).toBe('15');
        expect(res.body).toMatchObject({
          code: 'system_overloaded',
          reason: 'cpu_load',
          loadRatio: 2.8,
          eventLoopLagP99Ms: 30,
          // The branch + worktree are committed before the refusing
          // loadSession; the body must expose the branched id so the
          // caller can rehydrate the same child once load subsides
          // (retrying the slug would otherwise hit worktree_exists).
          sessionId: expect.any(String),
        });
        expect(res.body.sessionId).not.toBe('source-session');
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.getHeadCommit = undefined;
        await fsp.rm(repo, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it('records the source checkout HEAD as worktreeBase when it diverges from the repo top (R5-4)', async () => {
      // Canonicalize: on macOS the default TMPDIR is a symlinked path
      // (/var -> /private/var) and the route records the realpath, so the
      // raw mkdtemp path would not match sidecar.originalCwd (R5-4).
      const repo = await fsp.realpath(
        await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-branch-diverge-repo-')),
      );
      const runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-branch-diverge-runtime-'),
      );
      const slug = 'branch-diverge';
      const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
      const siblingPath = path.join(repo, '.qwen', 'worktrees', 'sibling');
      try {
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
        await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], {
          cwd: repo,
        });
        await execFileAsync(
          'git',
          ['config', 'core.hooksPath', path.join(repo, '.git', 'empty-hooks')],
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
        const rootHead = stdout.trim();
        // The source session lives in a sibling managed worktree that
        // committed ahead of the repo top. The branch worktree is created
        // at the SIBLING's HEAD, while originalHeadCommit must keep
        // describing the repo top for the handoff's local_head_moved gate.
        await execFileAsync(
          'git',
          ['worktree', 'add', '--detach', siblingPath, rootHead],
          { cwd: repo },
        );
        await fsp.writeFile(path.join(siblingPath, 'ahead.txt'), 'ahead\n');
        await execFileAsync('git', ['add', 'ahead.txt'], { cwd: siblingPath });
        await execFileAsync(
          'git',
          [
            '-c',
            'user.name=Qwen Test',
            '-c',
            'user.email=qwen@example.com',
            'commit',
            '-m',
            'sibling work',
          ],
          { cwd: siblingPath },
        );
        const { stdout: siblingStdout } = await execFileAsync(
          'git',
          ['rev-parse', 'HEAD'],
          { cwd: siblingPath },
        );
        const siblingHead = siblingStdout.trim();
        expect(siblingHead).not.toBe(rootHead);
        await fsp.writeFile(
          path.join(siblingPath, '.qwen-session'),
          'source-session',
          'utf8',
        );
        const chatsDir = path.join(
          new Storage(repo, runtimeDir).getProjectDir(),
          'chats',
        );
        await fsp.mkdir(chatsDir, { recursive: true });
        await fsp.writeFile(
          path.join(chatsDir, 'source-session.worktree.json'),
          JSON.stringify({
            slug: 'sibling',
            worktreePath: siblingPath,
            worktreeBranch: '',
            originalCwd: repo,
            workspaceCwd: repo,
            originalBranch: 'main',
            originalHeadCommit: rootHead,
          }),
          'utf8',
        );
        // The repo-top HEAD read (the handoff gate base) stays the root's.
        mockBranchOps.getHeadCommit = async () => rootHead;
        mockWt.readSidecar = async (filePath: unknown) => {
          try {
            return JSON.parse(await fsp.readFile(String(filePath), 'utf8'));
          } catch {
            return null;
          }
        };
        await fsp.writeFile(
          path.join(siblingPath, 'session-carry.txt'),
          'sibling-carry\n',
        );
        const routedCarryEntry = {
          path: 'session-carry.txt',
          hash: (
            await execFileAsync(
              'git',
              ['hash-object', '--no-filters', '--', 'session-carry.txt'],
              { cwd: siblingPath },
            )
          ).stdout.trim(),
          executable:
            ((await fsp.stat(path.join(siblingPath, 'session-carry.txt')))
              .mode &
              0o100) !==
            0,
        };
        const createWorktreeCalls: unknown[][] = [];
        mockWt.impl = (cwd?: string) => ({
          isGitRepository: async () => true,
          // The mock must distinguish the two checkouts: flattening them
          // would hide the very divergence under test. Compare canonical
          // paths on both sides — macOS's default TMPDIR is a /var ->
          // /private/var symlink, so the raw mkdtemp siblingPath would
          // never equal the realpath'd cwd there.
          getRepoTopLevel: async () =>
            cwd !== undefined && realpathSync(cwd) === realpathSync(siblingPath)
              ? siblingPath
              : repo,
          getCurrentBranch: async () => 'main',
          getUserWorktreePath: () => worktreePath,
          createUserWorktree: async (...args: unknown[]) => {
            createWorktreeCalls.push(args);
            await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
            await execFileAsync(
              'git',
              ['worktree', 'add', '--detach', worktreePath, String(args[1])],
              { cwd: repo },
            );
            return {
              success: true,
              worktree: { slug, path: worktreePath, branch: '' },
              carriedEntries: [routedCarryEntry],
            };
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
          effectiveCwd: siblingPath,
          worktree: { slug: 'sibling', path: siblingPath, branch: '' },
        });
        bridge.branchSession = vi.fn(
          async (
            _sourceSessionId: string,
            branchRequest: { targetSessionId?: string },
          ) => ({
            sessionId: branchRequest.targetSessionId!,
            displayName: 'Worktree branch',
            forkedFrom: {
              sessionId: 'source-session',
              displayName: 'Source',
            },
            sourceWarnings: [],
          }),
        );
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

        expect(res.status).toBe(201);
        // The worktree was created at the source checkout's HEAD.
        expect(createWorktreeCalls[0]?.[1]).toBe(siblingHead);
        const { stdout: wtHead } = await execFileAsync(
          'git',
          ['rev-parse', 'HEAD'],
          { cwd: worktreePath },
        );
        expect(wtHead.trim()).toBe(siblingHead);
        const sidecar = JSON.parse(
          await fsp.readFile(
            path.join(chatsDir, `${res.body.sessionId}.worktree.json`),
            'utf8',
          ),
        );
        // originalHeadCommit keeps describing originalCwd's checkout (the
        // repo top); worktreeBase records the creation base. Swapping the
        // two re-breaks the return handoff, exit_worktree and the reaper.
        expect(sidecar.originalHeadCommit).toBe(rootHead);
        expect(sidecar.worktreeBase).toBe(siblingHead);
        expect(sidecar.originalCwd).toBe(repo);
        expect(sidecar.carriedFrom).toBe(realpathSync(siblingPath));
        expect(sidecar.carriedEntries).toEqual([routedCarryEntry]);
      } finally {
        mockWt.impl = undefined;
        mockWt.readSidecar = undefined;
        mockBranchOps.getHeadCommit = undefined;
        await fsp.rm(repo, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });
  });
});
