/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectReleaseRecord,
  fakeDaemonLog,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  execFileAsync,
  mockWt,
  mockBranchOps,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { type AddressInfo } from 'node:net';
import * as os from 'node:os';
import { preclassifyWorktreeCleanup } from './server/worktree-orphan-cleanup.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionNotFoundError } from './acp-session-bridge.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';

describe('createServeApp', () => {
  describe('POST /session', () => {
    it.each([
      {
        label: 'reports { success: false }',
        rejects: false,
        expectedError: 'Failed to remove worktree: index.lock held',
      },
      {
        label: 'rejects',
        rejects: true,
        expectedError: 'index.lock held',
      },
    ])(
      'names the checkout when session_id_not_honored rollback removal $label',
      async ({ rejects, expectedError }) => {
        const removed: string[] = [];
        const daemonLog = fakeDaemonLog();
        const canonicalPath = `${WS_BOUND}/.qwen/worktrees/idfail-wt`;
        const bridge = fakeBridge({
          // Orphan delete succeeds, so the removal branch actually runs.
          killImpl: async () => true,
          summaryImpl: (sessionId) => {
            if (sessionId !== 'unexpected-idfail-id') {
              throw new SessionNotFoundError(sessionId);
            }
            return {
              sessionId,
              workspaceCwd: WS_BOUND,
              createdAt: '2026-01-01T00:00:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
            };
          },
        });
        const origSpawn = bridge.spawnOrAttach.bind(bridge);
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementationOnce(
          async (req) => ({
            ...(await origSpawn(req)),
            sessionId: 'unexpected-idfail-id',
            currentCwd: canonicalPath,
          }),
        );
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, daemonLog },
        );
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
          getCurrentBranch: () => Promise.resolve('main'),
          getRepoTopLevel: () => Promise.resolve(WS_BOUND),
          createUserWorktree: () =>
            Promise.resolve({
              success: true,
              worktree: { path: canonicalPath, branch: 'worktree-idfail-wt' },
            }),
          // The real service RESOLVES a failure object for git-level failures;
          // a rejection is the other shape a pre-swallowing `.catch` would hide.
          removeUserWorktree: async (slug: string) => {
            removed.push(slug);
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
            .send({
              sessionId: '33333333-3333-4333-8333-333333333333',
              worktree: { slug: 'idfail-wt' },
            });
          expect(res.status).toBe(500);
          expect(res.body.code).toBe('session_id_not_honored');
          expect(removed).toEqual(['idfail-wt']);
          expect(daemonLog.warn).toHaveBeenCalledWith(
            'worktree removal failed during session_id_not_honored rollback',
            expect.objectContaining({
              sessionId: 'unexpected-idfail-id',
              slug: 'idfail-wt',
              path: canonicalPath,
              branch: 'worktree-idfail-wt',
              error: expectedError,
            }),
          );
        } finally {
          mockWt.realpath = undefined;
          mockWt.impl = undefined;
        }
      },
    );

    it('logs a warning naming slug/path/branch when preserving a worktree after inconclusive session_id_not_honored cleanup', async () => {
      const removed: string[] = [];
      const daemonLog = fakeDaemonLog();
      const canonicalPath = `${WS_BOUND}/.qwen/worktrees/mismatch-wt`;
      const bridge = fakeBridge({
        killImpl: async () => false,
        summaryImpl: (sessionId) => {
          if (sessionId !== 'unexpected-other-id') {
            throw new SessionNotFoundError(sessionId);
          }
          return {
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          };
        },
      });
      const origSpawn = bridge.spawnOrAttach.bind(bridge);
      vi.spyOn(bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => ({
        ...(await origSpawn(req)),
        sessionId: 'unexpected-other-id',
        currentCwd: canonicalPath,
      }));
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        getRepoTopLevel: () => Promise.resolve(WS_BOUND),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: {
              path: canonicalPath,
              branch: 'worktree-mismatch-wt',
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
          .send({
            sessionId: '11111111-1111-4111-8111-111111111111',
            worktree: { slug: 'mismatch-wt' },
          });
        expect(res.status).toBe(500);
        expect(res.body.code).toBe('session_id_not_honored');
        expect(removed).toEqual([]);
        expect(daemonLog.warn).toHaveBeenCalledWith(
          expect.stringContaining('session_id_not_honored'),
          expect.objectContaining({
            sessionId: 'unexpected-other-id',
            slug: 'mismatch-wt',
            path: canonicalPath,
            branch: 'worktree-mismatch-wt',
          }),
        );
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('passes both workspace and distinct repo top-level worktree roots in initialCwd.allowedRoots (R2-3)', async () => {
      const repoTop = '/monorepo-root';
      const canonicalPath = `${repoTop}/.qwen/worktrees/subdir-wt`;
      const bridge = fakeBridge();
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
        getRepoTopLevel: () => Promise.resolve(repoTop),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: { path: canonicalPath, branch: '' },
          }),
        removeUserWorktree: () => Promise.resolve(),
      });
      mockWt.realpath = (p) => p;

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'subdir-wt' } });
        expect(res.status).toBe(200);
        expect(spawnSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            initialCwd: {
              path: canonicalPath,
              allowedRoots: [
                `${WS_BOUND}/.qwen/worktrees`,
                `${repoTop}/.qwen/worktrees`,
              ],
            },
          }),
        );
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('returns 403 directory_not_trusted with path and still rolls back the checkout when initialCwd fails folder trust (R2-5)', async () => {
      const removed: string[] = [];
      const untrustedPath = `${WS_BOUND}/.qwen/worktrees/untrusted-wt`;
      const bridge = fakeBridge();
      vi.spyOn(bridge, 'spawnOrAttach').mockRejectedValueOnce(
        Object.assign(new Error(`Directory not trusted: ${untrustedPath}`), {
          code: -32001,
          data: { errorKind: 'directory_not_trusted', path: untrustedPath },
        }),
      );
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
            worktree: { path: untrustedPath, branch: '' },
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
          .send({ worktree: { slug: 'untrusted-wt' } });
        expect(res.status).toBe(403);
        expect(res.body).toEqual({
          error: `Directory not trusted: ${untrustedPath}`,
          code: 'directory_not_trusted',
          path: untrustedPath,
        });
        expect(removed).toEqual(['untrusted-wt']);
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('maps initialCwd rejection during spawnOrAttach to 500 worktree_relocate_failed and cleans up the worktree', async () => {
      const removed: string[] = [];
      const bridge = fakeBridge();
      vi.spyOn(bridge, 'spawnOrAttach').mockRejectedValueOnce(
        Object.assign(new Error('Path outside allowed roots'), {
          code: -32004,
          data: { errorKind: 'containment_violation' },
        }),
      );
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

    it('fails closed when spawnOrAttach returns an unexpected currentCwd', async () => {
      const removed: string[] = [];
      const changeSessionCwd = vi.fn();
      const bridge = fakeBridge({
        changeSessionCwdImpl: async (sessionId) => {
          changeSessionCwd();
          return {
            sessionId,
            previousCwd: WS_BOUND,
            newCwd: `${WS_BOUND}/.qwen/worktrees/my-task`,
            warnings: [],
          };
        },
      });
      const origSpawn = bridge.spawnOrAttach.bind(bridge);
      vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => ({
        ...(await origSpawn(req)),
        currentCwd: `${WS_BOUND}/.qwen/worktrees/wrong-dir`,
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
        expect(changeSessionCwd).not.toHaveBeenCalled();
        expect(removed).toEqual(['my-task']);
      } finally {
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it.each([
      { removedSession: true, expectedRemoved: ['my-task'] },
      { removedSession: false, expectedRemoved: [] },
    ])(
      'keeps worktree intact on post-spawn generation close when entered during spawn and session cleanup returns $removedSession',
      async ({ removedSession, expectedRemoved }) => {
        const removed: string[] = [];
        const canonicalPath = `${WS_BOUND}/.qwen/worktrees/my-task`;
        const generationGuard = createWorkspaceGenerationGuard();
        const bridge = fakeBridge({
          killImpl: async () => removedSession,
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          }),
        });
        const origSpawn = bridge.spawnOrAttach.bind(bridge);
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
          const spawned = await origSpawn(req);
          generationGuard.close();
          return { ...spawned, currentCwd: canonicalPath };
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'wt-gen-primary',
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
              worktree: {
                path: canonicalPath,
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

          expect(res.status).toBe(503);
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

    it.each([
      {
        label: 'reports { success: false }',
        rejects: false,
        expectedError: 'Failed to remove worktree: index.lock held',
      },
      { label: 'rejects', rejects: true, expectedError: 'index.lock held' },
    ])(
      'names the checkout when persistence rollback removal $label',
      async ({ rejects, expectedError }) => {
        const removed: string[] = [];
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
          killImpl: async () => true,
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
          { bridge, daemonLog },
        );
        const wtPath = `${WS_BOUND}/.qwen/worktrees/persist-wt`;
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
          getCurrentBranch: () => Promise.resolve('main'),
          createUserWorktree: () =>
            Promise.resolve({
              success: true,
              worktree: { path: wtPath, branch: 'worktree-persist-wt' },
            }),
          // Both shapes: the service RESOLVES a failure object for git-level
          // failures, and a rejection is the other shape a pre-swallowing
          // `.catch` would hide.
          removeUserWorktree: async (slug: string) => {
            removed.push(slug);
            if (rejects) throw new Error('index.lock held');
            return {
              success: false,
              error: 'Failed to remove worktree: index.lock held',
            };
          },
        });
        mockWt.realpath = (p) => p;
        mockWt.createMarker = () =>
          Promise.reject(new Error('marker write failed'));

        try {
          const res = await request(app)
            .post('/session')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ worktree: { slug: 'persist-wt' } });
          expect(res.status).toBe(500);
          expect(res.body.code).toBe('worktree_persistence_failed');
          expect(removed).toEqual(['persist-wt']);
          expect(daemonLog.warn).toHaveBeenCalledWith(
            'worktree removal failed during persistence rollback',
            expect.objectContaining({
              slug: 'persist-wt',
              path: wtPath,
              branch: 'worktree-persist-wt',
              error: expectedError,
            }),
          );
        } finally {
          mockWt.realpath = undefined;
          mockWt.impl = undefined;
          mockWt.createMarker = undefined;
        }
      },
    );

    it.each([
      {
        label: 'reports { success: false }',
        rejects: false,
        expectedError: 'Failed to remove worktree: index.lock held',
      },
      { label: 'rejects', rejects: true, expectedError: 'index.lock held' },
    ])(
      'names the checkout when generation-closed rollback removal $label',
      async ({ rejects, expectedError }) => {
        const removed: string[] = [];
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
          killImpl: async () => true,
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          }),
        });
        const canonicalPath = `${WS_BOUND}/.qwen/worktrees/genclosed-wt`;
        const generationGuard = createWorkspaceGenerationGuard();
        const origSpawn = bridge.spawnOrAttach.bind(bridge);
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
          const spawned = await origSpawn(req);
          // Closing the generation after spawn makes the post-spawn
          // assertRuntimeGenerationOpen throw into the rollback branch.
          generationGuard.close();
          return { ...spawned, currentCwd: canonicalPath };
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'genclosed-wt-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
          generationGuard,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { workspaceRegistry: createWorkspaceRegistry([runtime]), daemonLog },
        );
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
          getCurrentBranch: () => Promise.resolve('main'),
          getRepoTopLevel: () => Promise.resolve(WS_BOUND),
          createUserWorktree: () =>
            Promise.resolve({
              success: true,
              worktree: {
                path: canonicalPath,
                branch: 'worktree-genclosed-wt',
              },
            }),
          removeUserWorktree: async (slug: string) => {
            removed.push(slug);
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
            .send({ worktree: { slug: 'genclosed-wt' } });
          expect(res.status).toBe(503);
          expect(removed).toEqual(['genclosed-wt']);
          expect(daemonLog.warn).toHaveBeenCalledWith(
            'worktree removal failed during generation-closed rollback',
            expect.objectContaining({
              slug: 'genclosed-wt',
              path: canonicalPath,
              branch: 'worktree-genclosed-wt',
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
        label: 'reports { success: false }',
        rejects: false,
        expectedError: 'Failed to remove worktree: index.lock held',
      },
      { label: 'rejects', rejects: true, expectedError: 'index.lock held' },
    ])(
      'names the checkout when early-return rollback removal $label',
      async ({ rejects, expectedError }) => {
        const removed: string[] = [];
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
          killImpl: async () => true,
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          }),
        });
        const wtPath = `${WS_BOUND}/.qwen/worktrees/earlyret-wt`;
        let spawnStarted!: () => void;
        const started = new Promise<void>((r) => {
          spawnStarted = r;
        });
        let releaseSpawn!: () => void;
        const gate = new Promise<void>((r) => {
          releaseSpawn = r;
        });
        const origSpawn = bridge.spawnOrAttach.bind(bridge);
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
          const spawned = await origSpawn(req);
          spawnStarted();
          // Hold the spawn open so the client can disconnect first: the
          // route then takes the `isClientDisconnected(res)` early-return
          // branch.
          await gate;
          return { ...spawned, currentCwd: wtPath };
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, daemonLog },
        );
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
          getCurrentBranch: () => Promise.resolve('main'),
          getRepoTopLevel: () => Promise.resolve(WS_BOUND),
          createUserWorktree: () =>
            Promise.resolve({
              success: true,
              worktree: { path: wtPath, branch: 'worktree-earlyret-wt' },
            }),
          removeUserWorktree: async (slug: string) => {
            removed.push(slug);
            if (rejects) throw new Error('index.lock held');
            return {
              success: false,
              error: 'Failed to remove worktree: index.lock held',
            };
          },
        });
        mockWt.realpath = (p) => p;
        const server = app.listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const port = (server.address() as AddressInfo).port;
        let socketClosed!: () => void;
        const closed = new Promise<void>((r) => {
          socketClosed = r;
        });
        server.on('request', (_req, res) => {
          res.once('close', () => socketClosed());
        });

        try {
          const http = await import('node:http');
          const body = JSON.stringify({ worktree: { slug: 'earlyret-wt' } });
          const httpReq = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/session',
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
          // Wait for the SERVER-side response to close: only then is
          // `res.destroyed` true and the early-return branch reachable.
          // `res.writable` stays true here — see client-disconnect.test.ts.
          await closed;
          releaseSpawn();
          // Positive precondition: the reap branch must actually run, not
          // just "no removal happened".
          await vi.waitFor(() =>
            expect(daemonLog.info.mock.calls.map((c) => c[0])).toContain(
              'session reaped (client disconnected before response)',
            ),
          );
          await vi.waitFor(() => expect(removed).toEqual(['earlyret-wt']));
          expect(daemonLog.warn).toHaveBeenCalledWith(
            'worktree removal failed during early-return rollback',
            expect.objectContaining({
              slug: 'earlyret-wt',
              path: wtPath,
              branch: 'worktree-earlyret-wt',
              error: expectedError,
            }),
          );
        } finally {
          releaseSpawn();
          await new Promise((resolve) => server.close(resolve));
          mockWt.realpath = undefined;
          mockWt.impl = undefined;
        }
      },
    );

    it.each([
      { label: 'fresh child', attached: false, kill: 'removed' },
      { label: 'adopted mid-window', attached: false, kill: 'kept' },
      { label: 'kill refused', attached: false, kill: 'failed' },
      { label: 'attached caller', attached: true, kill: 'removed' },
    ] as const)(
      'reaps a restored session ($label) when the caller disconnects mid-load',
      async ({ attached, kill }) => {
        // The restore route feeds `isCancelled` from the same predicate. With
        // the old `!res.writable` closure this never cancelled, leaving a
        // restored session in `byId` that no client holds the id of. The
        // outcome line must name what the cleanup actually did: a refused
        // kill leaves the session resident and is not a reap.
        let loadStarted!: () => void;
        const started = new Promise<void>((r) => {
          loadStarted = r;
        });
        let releaseLoad!: () => void;
        const gate = new Promise<void>((r) => {
          releaseLoad = r;
        });
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
          killImpl: async () => {
            if (kill === 'failed') throw new Error('bridge refused the kill');
            return kill === 'removed';
          },
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 0,
            hasActivePrompt: false,
          }),
          loadImpl: async (req) => {
            loadStarted();
            await gate;
            return {
              sessionId: req.sessionId,
              workspaceCwd: req.workspaceCwd,
              attached,
              clientId: req.clientId ?? 'client-load',
              state: {},
              hasActivePrompt: false,
            };
          },
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, daemonLog },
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
            path: '/session/restored-cancel/load',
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
          releaseLoad();
          if (attached) {
            await vi.waitFor(() =>
              expect(bridge.detachCalls.map((c) => c.sessionId)).toContain(
                'restored-cancel',
              ),
            );
            expect(bridge.killCalls).toEqual([]);
          } else {
            await vi.waitFor(() =>
              expect(bridge.killCalls).toEqual([
                {
                  sessionId: 'restored-cancel',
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
                removed: 'restored session reaped (restore cancelled)',
                kept: 'restored session kept (restore cancelled)',
                detached: 'restored session detached (restore cancelled)',
                failed: 'restored session cleanup failed',
              }[outcome],
              outcome === 'kept'
                ? {
                    sessionId: 'restored-cancel',
                    outcome,
                    clientCount: 0,
                  }
                : { sessionId: 'restored-cancel', outcome },
              outcome,
            ),
          );
        } finally {
          releaseLoad();
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );

    it.each([
      {
        label: 'adopted by a second client',
        killFails: false,
        clientCount: 2,
        expectedMessage: 'session kept (client disconnected)',
        expectedPreserve:
          'preserving worktree because the disconnected session is still in use',
      },
      {
        label: 'refused during a drain with nobody attached',
        killFails: false,
        clientCount: 0,
        expectedMessage: 'session kept (client disconnected)',
        expectedPreserve:
          'preserving worktree because the disconnected session is still in use',
      },
      {
        label: 'the cleanup threw',
        killFails: true,
        clientCount: 0,
        expectedMessage:
          'session reap inconclusive (client disconnected before response)',
        expectedPreserve:
          'preserving worktree because the disconnected session cleanup was inconclusive',
      },
    ])(
      'names the kept checkout when the post-spawn reap is inconclusive: $label',
      async ({ killFails, clientCount, expectedMessage, expectedPreserve }) => {
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
          killImpl: async () => {
            if (killFails) throw new Error('kill boom');
            return false;
          },
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount,
            hasActivePrompt: false,
          }),
        });
        const wtPath = `${WS_BOUND}/.qwen/worktrees/kept-wt`;
        let spawnStarted!: () => void;
        const started = new Promise<void>((r) => {
          spawnStarted = r;
        });
        let releaseSpawn!: () => void;
        const gate = new Promise<void>((r) => {
          releaseSpawn = r;
        });
        const origSpawn = bridge.spawnOrAttach.bind(bridge);
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
          const spawned = await origSpawn(req);
          spawnStarted();
          await gate;
          return { ...spawned, currentCwd: wtPath };
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, daemonLog },
        );
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
          getCurrentBranch: () => Promise.resolve('main'),
          getRepoTopLevel: () => Promise.resolve(WS_BOUND),
          createUserWorktree: () =>
            Promise.resolve({
              success: true,
              worktree: { path: wtPath, branch: 'worktree-kept-wt' },
            }),
          removeUserWorktree: async () => ({ success: true }),
        });
        mockWt.realpath = (p) => p;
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
          const body = JSON.stringify({
            worktree: { slug: 'kept-wt' },
            displayName: 'Kept title',
          });
          const httpReq = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/session',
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
          releaseSpawn();
          await vi.waitFor(() =>
            expect(daemonLog.warn.mock.calls.map((c) => c[0])).toContain(
              expectedMessage,
            ),
          );
          expect(daemonLog.warn).toHaveBeenCalledWith(
            expectedPreserve,
            expect.objectContaining({
              slug: 'kept-wt',
              path: wtPath,
              branch: 'worktree-kept-wt',
            }),
          );
          if (!killFails) {
            // The record must carry what the bridge observed, not an assumed
            // second client: a drain refuses the kill with nobody attached.
            expect(daemonLog.warn).toHaveBeenCalledWith(expectedMessage, {
              sessionId: expect.any(String),
              outcome: 'kept',
              clientCount,
            });
          }
          await vi.waitFor(() =>
            expect(bridge.updateMetadataCalls).toEqual([
              expect.objectContaining({
                metadata: expect.objectContaining({
                  displayName: 'Kept title',
                  titleSource: 'auto',
                  initialTitle: true,
                }),
              }),
            ]),
          );
        } finally {
          releaseSpawn();
          mockWt.realpath = undefined;
          mockWt.impl = undefined;
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );

    it('registers the kept checkout so a later reaper can still find it', async () => {
      // R5-5: the kept arm returns before the answered path's registration.
      // Without the marker and the sidecar the surviving session owns a
      // checkout the orphan reaper cannot classify and a restart cannot
      // rebind — "preserved" would mean permanently unremovable.
      const repo = await fsp.realpath(
        await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-kept-reg-repo-')),
      );
      const runtimeDir = await fsp.realpath(
        await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-kept-reg-runtime-')),
      );
      const slug = 'kept-reg';
      const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
      const daemonLog = fakeDaemonLog();
      let spawnStarted!: () => void;
      const started = new Promise<void>((r) => {
        spawnStarted = r;
      });
      let releaseSpawn!: () => void;
      const gate = new Promise<void>((r) => {
        releaseSpawn = r;
      });
      let keptId: string | undefined;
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
        const actualGitWorktree = await vi.importActual<
          typeof import('@qwen-code/qwen-code-core/services/gitWorktreeService.js')
        >('@qwen-code/qwen-code-core/services/gitWorktreeService.js');
        const actualWorktreeSession = await vi.importActual<
          typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
        >('@qwen-code/qwen-code-core/services/worktreeSessionService.js');
        const createMarker = vi.fn((...args: unknown[]) =>
          (
            actualGitWorktree.createWorktreeSessionMarkerExclusive as (
              ...a: unknown[]
            ) => Promise<void>
          )(...args),
        );
        const writeSidecar = vi.fn((...args: unknown[]) =>
          (
            actualWorktreeSession.writeWorktreeSession as (
              ...a: unknown[]
            ) => Promise<void>
          )(...args),
        );
        mockWt.createMarker = createMarker;
        mockWt.writeSidecar = writeSidecar;
        mockWt.readSidecarStrict = (...args: unknown[]) =>
          (
            actualWorktreeSession.readWorktreeSessionStrict as (
              ...a: unknown[]
            ) => Promise<unknown>
          )(...args);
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
        // Close the runtime generation when killSession refuses — the exact
        // drain shape where a kept checkout still needs its marker and sidecar
        // to land so the reaper can classify it on restart.
        const generationGuard = createWorkspaceGenerationGuard();
        const bridge = fakeBridge({
          killImpl: async () => {
            generationGuard.close();
            return false;
          },
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: repo,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 0,
            hasActivePrompt: false,
          }),
        });
        const origSpawn = bridge.spawnOrAttach.bind(bridge);
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
          const spawned = await origSpawn(req);
          keptId = spawned.sessionId;
          spawnStarted();
          await gate;
          return { ...spawned, currentCwd: worktreePath };
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'kept-reg-primary',
          workspaceCwd: repo,
          sessionRuntimeBaseDir: runtimeDir,
          primary: true,
          bridge,
          generationGuard,
        });
        const app = createServeApp(
          { ...baseOpts, workspace: repo },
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
          const body = JSON.stringify({ worktree: { slug } });
          const httpReq = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/session',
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
          releaseSpawn();
          await vi.waitFor(() =>
            expect(daemonLog.warn).toHaveBeenCalledWith(
              'session kept (client disconnected)',
              {
                sessionId: keptId,
                outcome: 'kept',
                clientCount: 0,
              },
            ),
          );
          const canonicalWorktree = await fsp.realpath(worktreePath);
          expect(createMarker).toHaveBeenCalledWith(canonicalWorktree, keptId);
          expect(
            (
              await fsp.readFile(
                path.join(canonicalWorktree, '.qwen-session'),
                'utf8',
              )
            ).trim(),
          ).toBe(keptId);
          expect(writeSidecar).toHaveBeenCalledTimes(1);
          expect(daemonLog.warn.mock.calls.map((c) => c[0])).not.toContain(
            'kept worktree registration failed after disconnect',
          );
          // Drive the real orphan reaper classifier against the on-disk
          // sidecar to prove the kept checkout is genuinely reclaimable.
          const sessionService = new SessionService(repo, {
            runtimeBaseDir: runtimeDir,
          });
          const plan = await preclassifyWorktreeCleanup(
            sessionService,
            keptId!,
            repo,
          );
          expect(plan).toBeDefined();
          expect(plan?.sidecar.slug).toBe(slug);
          expect(plan?.sidecar.worktreePath).toBe(canonicalWorktree);
          expect(plan?.lockKey).toBe(canonicalWorktree);
        } finally {
          releaseSpawn();
          await new Promise((resolve) => server.close(resolve));
        }
      } finally {
        mockWt.impl = undefined;
        mockWt.createMarker = undefined;
        mockWt.writeSidecar = undefined;
        mockWt.readSidecarStrict = undefined;
        await fsp.rm(repo, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      }
    });

    it('preserves the kept checkout without deleting it when relocation fails after disconnect', async () => {
      // Adversarial case for the kept arm: if relocation fails for a session
      // whose kill was already refused, the kept helper must NOT reuse the
      // answered path's catch block (which kills the session and removes the
      // checkout it was supposed to preserve).
      const daemonLog = fakeDaemonLog();
      const removeUserWorktree = vi.fn(async () => ({ success: true }));
      const wtPath = `${WS_BOUND}/.qwen/worktrees/kept-reloc-fail`;
      const bridge = fakeBridge({
        killImpl: async () => false,
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-01-01T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      bridge.changeSessionCwd = vi.fn(async () => {
        throw new Error('relocation refused');
      });
      let spawnStarted!: () => void;
      const started = new Promise<void>((r) => {
        spawnStarted = r;
      });
      let releaseSpawn!: () => void;
      const gate = new Promise<void>((r) => {
        releaseSpawn = r;
      });
      const origSpawn = bridge.spawnOrAttach.bind(bridge);
      vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
        const spawned = await origSpawn(req);
        spawnStarted();
        await gate;
        // Leave currentCwd on workspaceCwd so ensureSessionInWorktree falls
        // back to changeSessionCwd and hits the relocation failure.
        return { ...spawned, currentCwd: WS_BOUND };
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );
      mockWt.impl = () => ({
        isGitRepository: () => Promise.resolve(true),
        getCurrentBranch: () => Promise.resolve('main'),
        getRepoTopLevel: () => Promise.resolve(WS_BOUND),
        createUserWorktree: () =>
          Promise.resolve({
            success: true,
            worktree: { path: wtPath, branch: 'worktree-kept-reloc-fail' },
          }),
        removeUserWorktree,
      });
      mockWt.realpath = (p) => p;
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
        const body = JSON.stringify({ worktree: { slug: 'kept-reloc-fail' } });
        const httpReq = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/session',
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
        releaseSpawn();
        await vi.waitFor(() =>
          expect(daemonLog.warn).toHaveBeenCalledWith(
            'session kept (client disconnected)',
            {
              sessionId: expect.any(String),
              outcome: 'kept',
              clientCount: 1,
            },
          ),
        );
        expect(removeUserWorktree).not.toHaveBeenCalled();
        // Only the initial orphan-reap attempt should have called killSession;
        // the relocation catch must not re-attempt a kill.
        expect(bridge.killCalls).toHaveLength(1);
        const warnMessages = daemonLog.warn.mock.calls.map((c) => c[0]);
        expect(warnMessages).toContain(
          'kept worktree registration failed after disconnect',
        );
        expect(warnMessages).toContain(
          'preserving worktree because the disconnected session is still in use',
        );
        expect(warnMessages).not.toContain('worktree cd failed, rolling back');
        expect(warnMessages).not.toContain(
          'preserving worktree after relocation failure because session cleanup was inconclusive',
        );
      } finally {
        releaseSpawn();
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it.each([
      { label: 'reaped', killReturns: true },
      { label: 'kept', killReturns: false },
    ])(
      'rolls the branch spawn back on disconnect ($label)',
      async ({ killReturns }) => {
        // R5-10: a `branch` body moves the shared HEAD before the spawn, so
        // the disconnect arms must either restore the base ref and delete the
        // branch, or hand the reservation to the active map. Without this the
        // workspace stays on the new branch and the next branch request 409s.
        const daemonLog = fakeDaemonLog();
        const checkoutRef = vi.fn(async () => {});
        const deleteBranch = vi.fn(async () => {});
        const bridge = fakeBridge({
          killImpl: async () => killReturns,
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: killReturns ? 0 : 1,
            hasActivePrompt: false,
          }),
        });
        let spawnStarted!: () => void;
        const started = new Promise<void>((r) => {
          spawnStarted = r;
        });
        let releaseSpawn!: () => void;
        const gate = new Promise<void>((r) => {
          releaseSpawn = r;
        });
        let spawnedId: string | undefined;
        const origSpawn = bridge.spawnOrAttach.bind(bridge);
        vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
          const spawned = await origSpawn(req);
          spawnedId = spawned.sessionId;
          spawnStarted();
          await gate;
          return spawned;
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, daemonLog },
        );
        mockWt.impl = () => ({
          isGitRepository: () => Promise.resolve(true),
          getCurrentBranch: () => Promise.resolve('main'),
          getRepoTopLevel: () => Promise.resolve(WS_BOUND),
        });
        mockBranchOps.branchExists = () => Promise.resolve(false);
        mockBranchOps.isDirtyTree = () => Promise.resolve(false);
        mockBranchOps.getHeadCommit = () => Promise.resolve('a'.repeat(40));
        mockBranchOps.checkoutRef = checkoutRef;
        mockBranchOps.deleteBranch = deleteBranch;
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
          const body = JSON.stringify({ branch: { name: 'feat/disconnect' } });
          const httpReq = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/session',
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
          releaseSpawn();
          if (killReturns) {
            await vi.waitFor(() =>
              expectReleaseRecord(
                daemonLog,
                'session reaped (client disconnected before response)',
                { sessionId: expect.any(String), outcome: 'removed' },
                'removed',
              ),
            );
            // The base ref is restored before the branch is deleted: git
            // refuses to delete the checked-out branch.
            expect(checkoutRef).toHaveBeenCalledWith(WS_BOUND, 'main');
            expect(deleteBranch).toHaveBeenCalledWith(
              WS_BOUND,
              'feat/disconnect',
            );
          } else {
            await vi.waitFor(() =>
              expect(daemonLog.warn).toHaveBeenCalledWith(
                'session kept (client disconnected)',
                {
                  sessionId: expect.any(String),
                  outcome: 'kept',
                  clientCount: 1,
                },
              ),
            );
            expect(deleteBranch).not.toHaveBeenCalled();
            // The reservation moved from the in-flight map to the active one.
            // Both refuse a second branch, but only the active entry names the
            // session that owns it — a stranded in-flight entry answers
            // "already being created" with no id, forever.
            const next = await request(app)
              .post('/session')
              .set('Host', `127.0.0.1:${baseOpts.port}`)
              .send({ branch: { name: 'feat/after' } });
            expect(next.status).toBe(409);
            expect(next.body.existingSessionId).toBe(spawnedId);
            expect(next.body.error).toContain('already active');
          }
        } finally {
          releaseSpawn();
          mockWt.impl = undefined;
          mockBranchOps.branchExists = undefined;
          mockBranchOps.isDirtyTree = undefined;
          mockBranchOps.getHeadCommit = undefined;
          mockBranchOps.checkoutRef = undefined;
          mockBranchOps.deleteBranch = undefined;
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );

    it('detaches instead of killing when an attaching caller disconnects post-spawn', async () => {
      // The attached arm of the post-spawn reap: the attachCount bump done
      // inside spawnOrAttach is fictitious once that caller is gone, so it
      // must be rolled back rather than killing a session another client owns.
      const daemonLog = fakeDaemonLog();
      const bridge = fakeBridge();
      let spawnStarted!: () => void;
      const started = new Promise<void>((r) => {
        spawnStarted = r;
      });
      let releaseSpawn!: () => void;
      const gate = new Promise<void>((r) => {
        releaseSpawn = r;
      });
      const origSpawn = bridge.spawnOrAttach.bind(bridge);
      vi.spyOn(bridge, 'spawnOrAttach').mockImplementation(async (req) => {
        const spawned = await origSpawn(req);
        spawnStarted();
        await gate;
        return { ...spawned, attached: true };
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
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
          path: '/session',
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
        releaseSpawn();
        await vi.waitFor(() => expect(bridge.detachCalls).toHaveLength(1));
        expect(bridge.killCalls).toEqual([]);
        await vi.waitFor(() =>
          expect(daemonLog.info.mock.calls).toContainEqual([
            'session detached (client disconnected before response)',
            expect.objectContaining({ outcome: 'detached' }),
            { accessLog: true },
          ]),
        );
        expect(daemonLog.warn.mock.calls.map((c) => c[0])).not.toContain(
          'session reaped (client disconnected before response)',
        );
      } finally {
        releaseSpawn();
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it.each([
      { removedSession: true, expectedRemoved: ['my-task'] },
      { removedSession: false, expectedRemoved: [] },
    ])(
      'fails closed on marker persistence failure when session cleanup returns $removedSession',
      async ({ removedSession, expectedRemoved }) => {
        const removed: string[] = [];
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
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
          { bridge, daemonLog },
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
        mockWt.createMarker = () =>
          Promise.reject(new Error('marker write failed'));

        try {
          const res = await request(app)
            .post('/session')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ worktree: { slug: 'my-task' } });

          expect(res.status).toBe(500);
          expect(res.body.code).toBe('worktree_persistence_failed');
          expect(bridge.changeSessionCwdCalls).toHaveLength(1);
          expect(bridge.killCalls).toEqual([
            {
              sessionId: 'fake-0',
              opts: { requireZeroAttaches: true },
            },
          ]);
          expect(removed).toEqual(expectedRemoved);
          if (removedSession) {
            expect(daemonLog.warn).not.toHaveBeenCalledWith(
              'worktree preserved after persistence cleanup was inconclusive',
              expect.anything(),
            );
          } else {
            expect(daemonLog.warn).toHaveBeenCalledWith(
              'worktree preserved after persistence cleanup was inconclusive',
              expect.objectContaining({
                sessionId: 'fake-0',
                slug: 'my-task',
                branch: 'worktree-my-task',
              }),
            );
          }
        } finally {
          mockWt.createMarker = undefined;
          mockWt.realpath = undefined;
          mockWt.impl = undefined;
        }
      },
    );

    it('fails closed when worktree persistence fails after relocation', async () => {
      const removed: string[] = [];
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
      mockWt.writeSidecar = () => Promise.reject(new Error('disk full'));

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe('worktree_persistence_failed');
        expect(bridge.changeSessionCwdCalls).toHaveLength(1);
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'fake-0',
            opts: { requireZeroAttaches: true },
          },
        ]);
        expect(removed).toEqual(['my-task']);
      } finally {
        mockWt.writeSidecar = undefined;
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });

    it('preserves the worktree when persistence cleanup cannot remove the session', async () => {
      const removed: string[] = [];
      const daemonLog = fakeDaemonLog();
      const bridge = fakeBridge({
        killImpl: async () => false,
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
        { bridge, daemonLog },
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
      mockWt.writeSidecar = () => Promise.reject(new Error('disk full'));

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ worktree: { slug: 'my-task' } });

        expect(res.status).toBe(500);
        expect(res.body.code).toBe('worktree_persistence_failed');
        expect(bridge.changeSessionCwdCalls).toHaveLength(1);
        expect(removed).toEqual([]);
        expect(daemonLog.warn).toHaveBeenCalledWith(
          'worktree preserved after persistence cleanup was inconclusive',
          expect.objectContaining({
            sessionId: 'fake-0',
            slug: 'my-task',
            branch: 'worktree-my-task',
          }),
        );
      } finally {
        mockWt.writeSidecar = undefined;
        mockWt.realpath = undefined;
        mockWt.impl = undefined;
      }
    });
  });
});
