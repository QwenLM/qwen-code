/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeDaemonLog,
  deferred,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  mockWt,
  mockBranchOps,
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
  WORK_A,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { type AddressInfo } from 'node:net';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { WebSocket } from 'ws';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { BridgeTimeoutError } from '@qwen-code/acp-bridge/status';
import {
  SessionNotFoundError,
  WorkspaceMismatchError,
  type BridgeSession,
} from './acp-session-bridge.js';
import { isValidSessionId } from './support/config/config.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';
import type { AcpHttpHandle } from './acp-http/index.js';

describe('createServeApp', () => {
  describe('POST /session', () => {
    it('returns a typed safe-retry error when channel initialization times out', async () => {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new BridgeTimeoutError('initialize', 10_000);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND });

      expect(res.status).toBe(504);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toEqual({
        error: 'AcpSessionBridge initialize timed out after 10000ms',
        code: 'init_timeout',
        errorKind: 'init_timeout',
        retryable: true,
        sideEffectPossible: false,
        phase: 'channel.initialize',
        timeoutMs: 10_000,
      });
    });

    it('does not promise sideEffectPossible:false when a branch body mutated git first', async () => {
      // The safe-retry contract is scoped to plain creation: a `branch`
      // body runs createBranch (moving the shared HEAD) BEFORE the channel
      // initialize handshake, and the rollback on failure is best-effort.
      // The init-timeout response must not tell a contract-trusting client
      // that no side effect is possible.
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new BridgeTimeoutError('initialize', 10_000);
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
      mockBranchOps.branchExists = () => Promise.resolve(false);
      mockBranchOps.isDirtyTree = () => Promise.resolve(false);
      mockBranchOps.getHeadCommit = () => Promise.resolve('a'.repeat(40));

      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND, branch: { name: 'feat/x' } });

        expect(res.status).toBe(504);
        expect(res.headers['retry-after']).toBeUndefined();
        expect(res.body.code).toBe('init_timeout');
        expect(res.body.phase).toBe('channel.initialize');
        expect(res.body.timeoutMs).toBe(10_000);
        expect(res.body.retryable).toBeUndefined();
        expect(res.body.sideEffectPossible).toBeUndefined();
      } finally {
        mockWt.impl = undefined;
        mockBranchOps.branchExists = undefined;
        mockBranchOps.isDirtyTree = undefined;
        mockBranchOps.getHeadCommit = undefined;
      }
    });

    it('maps the newSession dispatch timeout to its own retryable init_timeout contract', async () => {
      // `newSession` is the label on the dispatch that follows a successful
      // initialize: a timeout there leaves the session-creation outcome
      // ambiguous, but the daemon still classifies it as `init_timeout`
      // with a budget-derived Retry-After so fail-closed clients can back
      // off without treating it as an unrecoverable server error.
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new BridgeTimeoutError('newSession', 10_000);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND });

      expect(res.status).toBe(504);
      expect(res.headers['retry-after']).toBe('10');
      expect(res.body.code).toBe('init_timeout');
      expect(res.body.errorKind).toBe('init_timeout');
      expect(res.body.retryable).toBe(true);
      expect(res.body.timeoutMs).toBe(10_000);
      expect(res.body.phase).toBeUndefined();
      expect(res.body.sideEffectPossible).toBeUndefined();
    });

    it('200 when cwd is omitted (falls back to bound workspace, #3803 §02)', async () => {
      // Legacy primary compatibility: clients may omit `cwd`, in which case
      // the route falls back to `opts.workspace ?? process.cwd()`.
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(res.status).toBe(200);
      expect(bridge.calls[0]?.workspaceCwd).toBe(WS_BOUND);
    });

    it('forwards persistReasoningPreference only when requested', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          cwd: WS_BOUND,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
          persistReasoningPreference: true,
        });
      expect(res.status).toBe(200);
      expect(bridge.calls[0]?.persistReasoningPreference).toBe(true);

      const noReasoningBridge = fakeBridge();
      const noReasoningApp = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: noReasoningBridge, primaryWorkspaceTrusted: true },
      );
      const noReasoningRes = await request(noReasoningApp)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND, persistReasoningPreference: true });
      expect(noReasoningRes.status).toBe(200);
      expect(noReasoningBridge.calls[0]).toBeDefined();
      expect(
        'persistReasoningPreference' in (noReasoningBridge.calls[0] ?? {}),
      ).toBe(false);

      const plainBridge = fakeBridge();
      const plainApp = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: plainBridge, primaryWorkspaceTrusted: true },
      );
      const plainRes = await request(plainApp)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND });
      expect(plainRes.status).toBe(200);
      expect(plainBridge.calls[0]).toBeDefined();
      expect('persistReasoningPreference' in (plainBridge.calls[0] ?? {})).toBe(
        false,
      );

      const invalidBridge = fakeBridge();
      const invalidApp = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: invalidBridge, primaryWorkspaceTrusted: true },
      );
      const invalidRes = await request(invalidApp)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND, persistReasoningPreference: 'yes' });
      expect(invalidRes.status).toBe(400);
      expect(invalidBridge.calls).toHaveLength(0);

      const untrustedBridge = fakeBridge();
      const untrustedApp = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: untrustedBridge },
      );
      const untrustedRes = await request(untrustedApp)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          cwd: WS_BOUND,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
          persistReasoningPreference: true,
        });
      expect(untrustedRes.status).toBe(200);
      expect(untrustedBridge.calls[0]).toBeDefined();
      expect(
        untrustedBridge.calls[0]?.persistReasoningPreference,
      ).toBeUndefined();
    });

    it('returns retryable unavailable while the only workspace runtime is being replaced', async () => {
      const bridge = fakeBridge();
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'session-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
      });
      const registry = createWorkspaceRegistry([runtime]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: registry },
      );
      registry.beginReplacement(registry.primaryEntry, 'policy-2');

      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('1');
      expect(res.body).toEqual({
        error: 'Workspace runtime is not active.',
        code: 'workspace_runtime_unavailable',
        workspaceCwd: WS_BOUND,
        workspaceId: 'session-primary',
      });
      expect(bridge.calls).toEqual([]);
    });

    it('reaps a session created by a generation that closes in flight', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const bridge = fakeBridge({
        spawnImpl: async (req) => {
          generationGuard.close();
          return {
            sessionId: 'stale-session',
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'stale-client',
          };
        },
      });
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'session-primary',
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

      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('1');
      expect(res.body.code).toBe('workspace_runtime_unavailable');
      expect(bridge.killCalls).toEqual([
        {
          sessionId: 'stale-session',
          opts: { requireZeroAttaches: true },
        },
      ]);
    });

    it.each(['live', 'probe-error'] as const)(
      'removes an unowned worktree when post-spawn cleanup is inconclusive (%s)',
      async (cleanupState) => {
        const generationGuard = createWorkspaceGenerationGuard();
        const removed: string[] = [];
        const bridge = fakeBridge({
          spawnImpl: async (req) => {
            generationGuard.close();
            return {
              sessionId: 'stale-worktree-session',
              workspaceCwd: req.workspaceCwd,
              attached: false,
              clientId: 'stale-worktree-client',
            };
          },
          killImpl: async () => false,
          summaryImpl: (sessionId) => {
            if (cleanupState === 'probe-error') {
              throw new Error('bridge invariant');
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
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'session-primary',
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

        try {
          const res = await request(app)
            .post('/session')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ worktree: { slug: 'my-task' } });

          expect(res.status).toBe(503);
          expect(res.body.code).toBe('workspace_runtime_unavailable');
          expect(bridge.killCalls).toEqual([
            {
              sessionId: 'stale-worktree-session',
              opts: { requireZeroAttaches: true },
            },
          ]);
          // Relocation never ran, so nothing can own the checkout: the
          // worktree is removed even though the session cleanup outcome was
          // inconclusive (live summary / probe error).
          expect(removed).toEqual(['my-task']);
        } finally {
          mockWt.impl = undefined;
        }
      },
    );

    it('does not create after the generation closes during requested-id admission', async () => {
      const bridge = fakeBridge();
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'session-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
      });
      const workspaceRegistry = createWorkspaceRegistry([runtime]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry },
      );
      const scan = deferred<string | undefined>();
      const resolverSpy = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockReturnValue(scan.promise);

      try {
        const pending = request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId: '550e8400-e29b-41d4-a716-446655440004' })
          .then((response) => response);
        await vi.waitFor(() => expect(resolverSpy).toHaveBeenCalledOnce());
        expect(
          workspaceRegistry.beginReplacement(
            workspaceRegistry.primaryEntry,
            'policy-2',
          ),
        ).toBe(true);
        scan.resolve(undefined);

        const res = await pending;
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('workspace_runtime_unavailable');
        expect(bridge.calls).toEqual([]);
      } finally {
        scan.resolve(undefined);
        resolverSpy.mockRestore();
      }
    });

    it('forwards valid session source metadata to the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sourceType: 'scheduled_task', sourceId: 'task-123' });

      expect(res.status).toBe(200);
      expect(bridge.calls[0]).toMatchObject({
        sourceType: 'scheduled_task',
        sourceId: 'task-123',
      });
    });

    it('rejects sourceId without sourceType', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sourceId: 'task-123' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_session_source');
      expect(bridge.calls).toHaveLength(0);
    });

    it('rejects the daemon-owned Live Voice source namespace', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          sourceType: 'default',
          sourceId: 'realtime_voice:p1:h1:a1:forged',
        });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('reserved_session_source');
      expect(bridge.calls).toHaveLength(0);
    });

    it('rejects the reserved standalone source before validating sourceId', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sourceType: 'standalone', sourceId: 42 });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('reserved_session_source');
      expect(res.body.error).toContain('standalone');
      expect(bridge.calls).toHaveLength(0);
    });

    // Only the daemon's dispatcher creates these, in-process.
    it.each(['agent-host', 'agent'])(
      'rejects the reserved %s source',
      async (sourceType) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sourceType, sourceId: 'ag_x' });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('reserved_session_source');
        expect(bridge.calls).toHaveLength(0);
      },
    );

    it('forwards a valid UUID sessionId to the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });

      expect(res.status).toBe(200);
      expect(bridge.calls[0]).toMatchObject({
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
        sessionScope: 'thread',
      });
    });

    it('normalizes uppercase sessionId to lowercase', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionId: '550E8400-E29B-41D4-A716-446655440000' });

      expect(res.status).toBe(200);
      expect(bridge.calls[0]).toMatchObject({
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
      });
    });

    it('500 when the bridge does not honor the requested sessionId', async () => {
      const bridge = fakeBridge({
        spawnImpl: async (req) => ({
          sessionId: 'a-different-id-than-requested',
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'client-x',
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });

      expect(res.status).toBe(500);
      expect(res.body.code).toBe('session_id_not_honored');
      // The orphaned spawn (the id the agent returned instead of the
      // requested one) must be reaped via killSession with requireZeroAttaches.
      expect(bridge.killCalls).toEqual([
        {
          sessionId: 'a-different-id-than-requested',
          opts: { requireZeroAttaches: true },
        },
      ]);
    });

    it('detaches when a bridge mismatch attached to an existing session', async () => {
      const bridge = fakeBridge({
        spawnImpl: async (req) => ({
          sessionId: 'existing-session',
          workspaceCwd: req.workspaceCwd,
          attached: true,
          clientId: 'client-x',
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });

      expect(res.status).toBe(500);
      expect(res.body.code).toBe('session_id_not_honored');
      expect(bridge.detachCalls).toEqual([
        { sessionId: 'existing-session', clientId: 'client-x' },
      ]);
      expect(bridge.killCalls).toEqual([]);
    });

    it('409 when sessionId already exists (active or archived)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const resolverSpy = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockImplementation(async (sessionId) => sessionId);
      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('session_id_conflict');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        resolverSpy.mockRestore();
      }
    });

    it('rolls back the persisted recording after a definite startup rejection so the caller id stays retryable', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      const writeRecording = async () => {
        // The spawn's model leg persists its transcript record before the
        // selection is rejected and the bridge closes the live session.
        const chatsDir = path.join(
          new Storage(WS_BOUND).getProjectDir(),
          'chats',
        );
        await fsp.mkdir(chatsDir, { recursive: true });
        await fsp.writeFile(
          path.join(chatsDir, `${sessionId}.jsonl`),
          `${JSON.stringify({
            uuid: `${sessionId}-user-1`,
            parentUuid: null,
            sessionId,
            timestamp: '2026-01-01T00:00:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'model switch' }] },
            cwd: WS_BOUND,
          })}\n`,
        );
      };
      const bridge = fakeBridge({
        spawnImpl: async (req) => {
          if (req.startupConfig !== undefined) {
            await writeRecording();
            throw Object.assign(new Error('unsupported effort'), {
              code: 'startup_config_rejected',
            });
          }
          return {
            sessionId: req.sessionId ?? 'fake-startup-rollback',
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'client-startup-rollback',
          };
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const service = new SessionService(WS_BOUND);

      const rejected = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          sessionId,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
        });
      expect(rejected.status).toBe(422);
      expect(rejected.body.code).toBe('startup_config_rejected');
      await expect(
        service.findSessionIdIgnoringCase(sessionId),
      ).resolves.toBeUndefined();

      const retry = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionId });
      expect(retry.status).toBe(200);
      expect(retry.body.sessionId).toBe(sessionId);
    });

    it('rolls back the persisted recording after a definite startup rejection when the daemon generated the id', async () => {
      // The caller sent no sessionId, so only the rejection's own
      // `sessionId` can name the recording the spawn persisted before the
      // selection was rejected.
      const spawnedId = '550e8400-e29b-41d4-a716-446655440099';
      const bridge = fakeBridge({
        spawnImpl: async () => {
          const chatsDir = path.join(
            new Storage(WS_BOUND).getProjectDir(),
            'chats',
          );
          await fsp.mkdir(chatsDir, { recursive: true });
          await fsp.writeFile(
            path.join(chatsDir, `${spawnedId}.jsonl`),
            `${JSON.stringify({
              uuid: `${spawnedId}-user-1`,
              parentUuid: null,
              sessionId: spawnedId,
              timestamp: '2026-01-01T00:00:00.000Z',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'model switch' }] },
              cwd: WS_BOUND,
            })}\n`,
          );
          throw Object.assign(new Error('unsupported effort'), {
            code: 'startup_config_rejected',
            sessionId: spawnedId,
          });
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const service = new SessionService(WS_BOUND);

      const rejected = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
        });
      expect(rejected.status).toBe(422);
      expect(rejected.body.code).toBe('startup_config_rejected');
      expect(bridge.killCalls).toEqual([
        { sessionId: spawnedId, opts: { requireZeroAttaches: true } },
      ]);
      await expect(
        service.findSessionIdIgnoringCase(spawnedId),
      ).resolves.toBeUndefined();
    });

    it('keeps the persisted recording when a startup failure outcome is uncertain', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440001';
      const bridge = fakeBridge({
        spawnImpl: async () => {
          const chatsDir = path.join(
            new Storage(WS_BOUND).getProjectDir(),
            'chats',
          );
          await fsp.mkdir(chatsDir, { recursive: true });
          await fsp.writeFile(
            path.join(chatsDir, `${sessionId}.jsonl`),
            `${JSON.stringify({
              uuid: `${sessionId}-user-1`,
              parentUuid: null,
              sessionId,
              timestamp: '2026-01-01T00:00:00.000Z',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'model switch' }] },
              cwd: WS_BOUND,
            })}\n`,
          );
          throw new Error('transport closed');
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const service = new SessionService(WS_BOUND);

      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          sessionId,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
        });
      expect(res.status).toBe(500);
      await expect(service.findSessionIdIgnoringCase(sessionId)).resolves.toBe(
        sessionId,
      );
    });

    it('still answers the definite 422 when the recording rollback fails', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440002';
      const daemonLog = fakeDaemonLog();
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw Object.assign(new Error('unsupported effort'), {
            code: 'startup_config_rejected',
          });
        },
        killImpl: async () => {
          throw new Error('storage unavailable');
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );

      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          sessionId,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
        });

      // A failed rollback must not downgrade the definite rejection to the
      // uncertain 500 path; the id may stay occupied, so warn instead.
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('startup_config_rejected');
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'startup rejection recording rollback was inconclusive; the session id may stay occupied',
        { sessionId, error: 'storage unavailable' },
      );
    });

    it('still answers the definite 422 and warns when the recording rollback is refused', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-4466554400a1';
      const daemonLog = fakeDaemonLog();
      let spawned = false;
      const bridge = fakeBridge({
        spawnImpl: async () => {
          spawned = true;
          const chatsDir = path.join(
            new Storage(WS_BOUND).getProjectDir(),
            'chats',
          );
          await fsp.mkdir(chatsDir, { recursive: true });
          await fsp.writeFile(
            path.join(chatsDir, `${sessionId}.jsonl`),
            `${JSON.stringify({
              uuid: `${sessionId}-user-1`,
              parentUuid: null,
              sessionId,
              timestamp: '2026-01-01T00:00:00.000Z',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'model switch' }] },
              cwd: WS_BOUND,
            })}\n`,
          );
          throw Object.assign(new Error('unsupported effort'), {
            code: 'startup_config_rejected',
          });
        },
        // The orphan kill is refused (the session stays live), so the
        // helper removes nothing and reports the refusal by returning false.
        killImpl: async () => false,
        summaryImpl: (id) => {
          if (!spawned) throw new SessionNotFoundError(id);
          return {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: true,
          };
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );
      const service = new SessionService(WS_BOUND);

      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          sessionId,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
        });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe('startup_config_rejected');
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'startup rejection recording rollback was inconclusive; the session id may stay occupied',
        { sessionId },
      );
      await expect(service.findSessionIdIgnoringCase(sessionId)).resolves.toBe(
        sessionId,
      );
    });

    it('503 when persisted session state cannot be inspected', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const resolverSpy = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockRejectedValue(new Error('EACCES: runtime directory unreadable'));
      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });

        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({
          code: 'session_id_admission_unavailable',
          retryable: true,
        });
        expect(bridge.calls).toHaveLength(0);
      } finally {
        resolverSpy.mockRestore();
      }
    });

    it('uses the runtime-pinned SessionService without ambient storage context', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const resolverSpy = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockImplementation(async (sessionId) => sessionId);
      const runWithSpy = vi.spyOn(Storage, 'runWithRuntimeBaseDir');
      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('session_id_conflict');
        expect(runWithSpy).not.toHaveBeenCalled();
        expect(bridge.calls).toHaveLength(0);
      } finally {
        resolverSpy.mockRestore();
        runWithSpy.mockRestore();
      }
    });

    it('409 when concurrent request has same sessionId in flight', async () => {
      let resolveFirstSpawn!: (v: BridgeSession) => void;
      const firstSpawnBarrier = new Promise<BridgeSession>((r) => {
        resolveFirstSpawn = r;
      });
      let spawnCallCount = 0;
      const bridge = fakeBridge({
        spawnImpl: (req) => {
          spawnCallCount++;
          if (spawnCallCount === 1) {
            // First call hangs until released; resolve after a short delay
            // so the overall test does not deadlock.
            setTimeout(
              () =>
                resolveFirstSpawn({
                  sessionId: req.sessionId ?? 'fake-0',
                  workspaceCwd: req.workspaceCwd,
                  attached: false,
                  clientId: 'client-0',
                }),
              100,
            );
            return firstSpawnBarrier;
          }
          return Promise.resolve({
            sessionId: req.sessionId ?? 'fake-dup',
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'client-dup',
          });
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const sid = '550e8400-e29b-41d4-a716-446655440000';
      const makeReq = () =>
        request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId: sid });
      // Fire both concurrently; the 20 ms gap ensures the first holds the
      // daemon-wide requested-id claim before the second reaches admission.
      const [firstRes, secondRes] = await Promise.all([
        makeReq(),
        new Promise((r) => setTimeout(r, 20)).then(() => makeReq()),
      ]);
      const statuses = [firstRes.status, secondRes.status].sort();
      expect(statuses).toEqual([200, 409]);
      const conflict = firstRes.status === 409 ? firstRes : secondRes;
      expect(conflict.body.code).toBe('session_id_conflict');
      // Only the first request should have reached spawnOrAttach.
      expect(spawnCallCount).toBe(1);
    });

    it('shares requested sessionId admission between REST and ACP', async () => {
      let releaseSpawn!: () => void;
      const spawnGate = new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      });
      let spawnCallCount = 0;
      const bridge = fakeBridge({
        spawnImpl: async (req) => {
          spawnCallCount++;
          await spawnGate;
          return {
            sessionId: req.sessionId!,
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: req.clientId ?? 'rest-client',
          };
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const acpHandle = app.locals['acpHandle'] as AcpHttpHandle;
      acpHandle.attachServer(server);
      const port = (server.address() as AddressInfo).port;
      const sessionId = '550e8400-e29b-41d4-a716-446655440003';

      try {
        const rest = request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId })
          .then((response) => response);
        await vi.waitFor(() => expect(spawnCallCount).toBe(1));

        const acp = await new Promise<Record<string, unknown>>(
          (resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, {
              handshakeTimeout: 2000,
            });
            ws.on('open', () =>
              ws.send(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'initialize',
                }),
              ),
            );
            ws.on('message', (data) => {
              try {
                const message = JSON.parse(data.toString()) as Record<
                  string,
                  unknown
                >;
                if (message['id'] === 1) {
                  ws.send(
                    JSON.stringify({
                      jsonrpc: '2.0',
                      id: 2,
                      method: 'session/new',
                      params: {
                        workspaceCwd: WS_BOUND,
                        _meta: { 'qwen-code/sessionId': sessionId },
                      },
                    }),
                  );
                  return;
                }
                if (message['id'] === 2) {
                  ws.close();
                  resolve(message);
                }
              } catch (error) {
                ws.terminate();
                reject(error as Error);
              }
            });
            ws.on('error', reject);
          },
        );
        expect(acp['error']).toMatchObject({
          code: -32602,
          data: {
            httpStatus: 409,
            errorKind: 'session_id_conflict',
            conflict: 'pending',
          },
        });
        expect(spawnCallCount).toBe(1);

        releaseSpawn();
        await expect(rest).resolves.toMatchObject({ status: 200 });
        expect(bridge.calls).toHaveLength(1);
      } finally {
        releaseSpawn();
        acpHandle.dispose();
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('releases requested-id admission after a spawn failure', async () => {
      let spawnCallCount = 0;
      const bridge = fakeBridge({
        spawnImpl: (req) => {
          spawnCallCount++;
          if (spawnCallCount === 1) {
            return Promise.reject(new Error('spawn boom'));
          }
          return Promise.resolve({
            sessionId: req.sessionId ?? 'fake-retry',
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'client-retry',
          });
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const sid = '550e8400-e29b-41d4-a716-446655440000';
      const makeReq = () =>
        request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId: sid });
      const firstRes = await makeReq();
      expect(firstRes.status).toBe(500);
      const secondRes = await makeReq();
      expect(secondRes.status).toBe(200);
      expect(spawnCallCount).toBe(2);
    });

    it('409 when the sessionId is live on the daemon but not yet on disk', async () => {
      // A session's transcript JSONL is only written on its first message, so
      // a created-but-never-prompted session is invisible to the disk check.
      // Without the bridge liveness check the request falls through to the
      // agent's own guard and surfaces as an opaque 500 / -32603.
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      // Disk lookup explicitly reports "absent" so the 409 can only come from
      // the liveness check.
      const locationSpy = vi
        .spyOn(SessionService.prototype, 'getSessionLocation')
        .mockResolvedValue(undefined);
      try {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('session_id_conflict');
        expect(bridge.calls).toHaveLength(0);
      } finally {
        locationSpy.mockRestore();
      }
    });

    it('400 for UUID shapes the CLI isValidSessionId rejects', async () => {
      // The HTTP gate must stay a strict subset of config.ts's
      // isValidSessionId — an id the daemon accepts but the CLI rejects
      // yields a session `/resume <id>` can never address.
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const bad = [
        '01930000-0000-7000-a000-000000000001', // UUIDv7 (version nibble 7)
        '00000000-0000-0000-0000-000000000000', // nil UUID (version nibble 0)
        '550e8400-e29b-41d4-c716-446655440000', // variant nibble c
      ];
      for (const sessionId of bad) {
        expect(isValidSessionId(sessionId)).toBe(false);
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_session_id');
      }
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when sessionId is not a UUID (path traversal guard)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const bad = [
        '../../etc/cron.d/evil',
        'my-feature-branch',
        123,
        '',
        '550e8400-e29b-41d4-a716-446655440000-agent-foo',
      ];
      for (const sessionId of bad) {
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_session_id');
      }
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when cwd is relative', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: 'relative/path' });
      expect(res.status).toBe(400);
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when cwd is present but not a string (#3803 §02 — distinguishes omitted vs malformed)', async () => {
      // Three non-string shapes a buggy client / orchestrator could
      // serialize for the `cwd` field: `null`, a number, an object.
      // Pre-fix the route treated all three the same as "omitted" and
      // fell back to `boundWorkspace`, silently masking client bugs.
      // Now the route distinguishes "absent" (legitimate §02 fallback)
      // from "present but malformed" (client-side bug → 400 + actionable
      // error message). Empty string still falls through to the
      // `path.isAbsolute` check (and 400s there with the
      // "absolute path when provided" message).
      const malformed: unknown[] = [null, 123, { foo: 'bar' }, []];
      for (const cwd of malformed) {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/must be a string absolute path/);
        // Bridge must NOT be touched — silent fallback regressions
        // would otherwise let the malformed input hit `spawnOrAttach`.
        expect(bridge.calls).toHaveLength(0);
      }
    });

    it('400 when cwd is the empty string', async () => {
      // Empty string is technically a string so the type-check above
      // lets it through; `path.isAbsolute('')` is false so the
      // "must be an absolute path when provided" branch catches it.
      // Important: the `'cwd' in body` presence test means an empty
      // string is NOT treated as omitted (which would fall back to
      // boundWorkspace) — empty-string is the strongest "client
      // explicitly passed nothing useful" signal we have.
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '' });
      expect(res.status).toBe(400);
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 when cwd exceeds MAX_WORKSPACE_PATH_LENGTH (memory amplification guard)', async () => {
      // Real filesystem paths fit well under PATH_MAX (4096 on Linux).
      // A multi-MB `cwd` is either a malformed client or a memory-
      // amplification attempt — `WorkspaceMismatchError` interpolates
      // `requested` into `.message` twice, `sendBridgeError` writes it
      // to stderr, and `res.json` echoes it again, so a ~10 MB body
      // (right under express.json's 10 MB cap) would amplify to
      // ~60 MB/request × maxConnections. The route caps the input
      // before any of those echoes.
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      // Build an absolute path of MAX+1 chars. `path.isAbsolute`
      // sees the leading `/` and the length cap fires before the
      // isAbsolute branch — verifying both invariants in one go.
      const longCwd = `/${'a'.repeat(4096)}`;
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: longCwd });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/exceeds the 4096-character limit/);
      // Bridge must NOT be touched — silent fallback or pass-through
      // would defeat the cap.
      expect(bridge.calls).toHaveLength(0);
    });

    it('400 workspace_mismatch when bridge rejects cross-workspace cwd (#3803 §02)', async () => {
      // Single-workspace mode: bridge throws WorkspaceMismatchError
      // when the route forwards a non-bound cwd. Route translates
      // to 400 with code `workspace_mismatch` + both paths in the
      // body so orchestrator-aware clients can route correctly.
      const bridge = fakeBridge({
        spawnImpl: async (req) => {
          throw new WorkspaceMismatchError(WS_BOUND, req.workspaceCwd);
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_DIFFERENT });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'workspace_mismatch',
        boundWorkspace: WS_BOUND,
        requestedWorkspace: WS_DIFFERENT,
      });
    });

    it('200 with the BridgeSession shape on success', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a', modelServiceId: 'qwen-prod' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        sessionId: 'fake-0',
        workspaceCwd: WORK_A,
        attached: false,
        clientId: 'client-0',
      });
      expect(bridge.calls).toEqual([
        {
          workspaceCwd: WORK_A,
          modelServiceId: 'qwen-prod',
          baseCommit: 'a'.repeat(40),
        },
      ]);
    });

    it('forwards startupConfig and rejects conflicts before spawning', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const startupConfig = {
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'high',
      };
      const response = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a', startupConfig });
      expect(response.status).toBe(200);
      expect(bridge.calls).toEqual([
        { workspaceCwd: WORK_A, startupConfig, baseCommit: 'a'.repeat(40) },
      ]);
      for (const body of [
        { startupConfig, sessionScope: 'single' },
        { startupConfig, modelServiceId: 'legacy' },
        { startupConfig: { reasoningEffort: 'high' } },
        { startupConfig: { ...startupConfig, persist: true } },
      ]) {
        const rejected = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: '/work/a', ...body });
        expect(rejected.status).toBe(400);
        expect(rejected.body.code).toBe('invalid_startup_config');
      }
      expect(bridge.calls).toHaveLength(1);
    });

    it('forwards create-time planMode and rejects invalid combinations before spawning', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const ok = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a', approvalMode: 'yolo', planMode: true });
      expect(ok.status).toBe(200);
      expect(bridge.calls[0]?.planMode).toBe(true);
      expect(bridge.calls[0]?.approvalMode).toBe('yolo');
      for (const body of [
        { planMode: true },
        { planMode: true, approvalMode: 'plan' },
        { planMode: true, approvalMode: 'yolo', sessionScope: 'single' },
      ]) {
        const bad = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: '/work/a', ...body });
        expect(bad.status).toBe(400);
        expect(bad.body.code).toBe('invalid_plan_mode');
      }
      expect(bridge.calls).toHaveLength(1);
    });

    it('passes through a valid `sessionScope` to the bridge (#4175 PR 5)', async () => {
      // Per-request override: even when the daemon-wide default is
      // `'single'`, the route forwards an explicit `'thread'` scope so
      // the bridge can isolate this caller's session. Symmetric for
      // `'single'` against a `'thread'` daemon.
      for (const scope of ['single', 'thread'] as const) {
        const bridge = fakeBridge();
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: '/work/a', sessionScope: scope });
        expect(res.status).toBe(200);
        expect(bridge.calls).toEqual([
          {
            workspaceCwd: WORK_A,
            sessionScope: scope,
            baseCommit: 'a'.repeat(40),
          },
        ]);
      }
    });

    it('forwards X-Qwen-Client-Id to the bridge on create/attach', async () => {
      const bridge = fakeBridge({
        spawnImpl: async (req) => ({
          sessionId: 'fake-identity',
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: req.clientId ?? 'client-new',
        }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-existing')
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(200);
      expect(res.body.clientId).toBe('client-existing');
      expect(bridge.calls).toEqual([
        {
          workspaceCwd: WORK_A,
          clientId: 'client-existing',
          baseCommit: 'a'.repeat(40),
        },
      ]);
    });

    it('400 invalid_client_id for malformed client id headers', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'bad client id')
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'invalid_client_id' });
      expect(bridge.calls).toHaveLength(0);
    });

    it('204 detaches without client identity when X-Qwen-Client-Id is absent', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/detach')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(204);
      expect(bridge.detachCalls).toEqual([{ sessionId: 'session-A' }]);
    });

    it('400 invalid_session_scope when `sessionScope` is not "single"/"thread"', async () => {
      // Anything outside the enum (`'user'`, `null`, a number, an object)
      // must 4xx with a typed `code` so HTTP clients can branch on the
      // failure shape rather than parsing the message. Bridge must NOT
      // be invoked — surfacing the invalid value as a clear 400 beats
      // throwing inside the bridge later.
      const malformed: unknown[] = ['user', '', 'SINGLE', null, 123, {}];
      for (const sessionScope of malformed) {
        const bridge = fakeBridge();
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: '/work/a', sessionScope });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ code: 'invalid_session_scope' });
        expect(bridge.calls).toHaveLength(0);
      }
    });

    it('omits `sessionScope` from the bridge request when the field is absent', async () => {
      // Backward-compat invariant: a pre-#4175-PR-5 client (no SDK
      // upgrade) sees identical behavior. The bridge sees no
      // `sessionScope` key, so its `defaultSessionScope` (the
      // daemon-wide `--sessionScope` value) is used unchanged.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(200);
      expect(bridge.calls).toEqual([
        { workspaceCwd: WORK_A, baseCommit: 'a'.repeat(40) },
      ]);
      // toEqual ignores undefined-valued keys, so assert the `sessionScope` key
      // is truly absent — that absence is the invariant this test guards.
      expect(bridge.calls[0]).not.toHaveProperty('sessionScope');
    });

    it('500 when bridge throws', async () => {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new Error('boom');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'boom' });
    });

    it('strips prototype-pollution keys from body (BZ9uv/va/vs/wD)', async () => {
      // `safeBody()` strips `__proto__` / `constructor` / `prototype`
      // and copies into an `Object.create(null)` target before any
      // route spreads it into the bridge call. Even if a client
      // sends those keys, neither the bridge request nor
      // `Object.prototype` ends up touched.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      // Build the body as a raw string so the server-side
      // `express.json` parser is the only path that could land the
      // dangerous key on the request object.
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('content-type', 'application/json')
        .send(
          '{"cwd":"/work/a","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
        );
      expect(res.status).toBe(200);
      expect(bridge.calls[0]?.workspaceCwd).toBe(WORK_A);
      // No prototype pollution: Object.prototype.polluted is
      // undefined. (This is the core security property — if the
      // dangerous key landed via spread, this check would fail.)
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    });
  });
});
