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
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { type AddressInfo } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import type { SubSessionLauncher } from './create-sub-session.js';
import { SessionService } from '@qwen-code/qwen-code-core';
import {
  SessionBusyError,
  SessionLimitExceededError,
  SessionNotFoundError,
  SystemOverloadedError,
  TotalSessionLimitExceededError,
} from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';

describe('createServeApp', () => {
  describe('POST /session/:id/side-task (skill-detail redaction, #9234)', () => {
    it('redacts skill bodies from the side-task response replay arrays', async () => {
      const commandsEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'side-task-session',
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
      bridge.createSideTaskSession = vi.fn(async () => ({
        sessionId: 'side-task-session',
        workspaceCwd: WS_BOUND,
        attached: false,
        clientId: 'client-side-task',
        state: {},
        liveJournal: [commandsEvent],
      }));
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'side-task-redaction',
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
        .post('/session/source-session/side-task')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ name: 'follow-up' });

      expect(res.status).toBe(201);
      const journal = res.body.liveJournal as Array<{
        data: { update: Record<string, unknown> };
      }>;
      const update = journal[0]!.data.update;
      expect(update['sessionUpdate']).toBe('available_commands_update');
      expect(update['availableCommands']).toEqual([
        { name: 'help', description: 'Help' },
      ]);
      const meta = update['_meta'] as Record<string, unknown>;
      expect(meta['availableSkills']).toEqual(['bugfix']);
      expect(meta).not.toHaveProperty('availableSkillDetails');
      expect(JSON.stringify(res.body)).not.toContain('x'.repeat(64));
    });

    it.each([
      {
        label: 'fresh child',
        attached: false,
        killMode: 'true' as const,
        removeMode: 'true' as const,
        outcome: 'removed',
        expectedMessage: 'side task reaped (caller disconnected)',
      },
      {
        label: 'still in use',
        attached: false,
        killMode: 'false' as const,
        removeMode: 'true' as const,
        outcome: 'kept',
        expectedMessage: 'side task kept (caller disconnected)',
      },
      {
        label: 'kill threw',
        attached: false,
        killMode: 'throw' as const,
        removeMode: 'true' as const,
        outcome: 'failed',
        expectedMessage: 'side task kill failed (caller disconnected)',
      },
      {
        label: 'transcript kept',
        attached: false,
        killMode: 'true' as const,
        removeMode: 'false' as const,
        outcome: 'transcript-kept',
        expectedMessage:
          'side task killed but transcript kept (caller disconnected)',
      },
      {
        label: 'transcript removal threw',
        attached: false,
        killMode: 'true' as const,
        removeMode: 'throw' as const,
        outcome: 'transcript-removal-failed',
        expectedMessage:
          'side task killed but transcript removal failed (caller disconnected)',
      },
      {
        label: 'attached caller',
        attached: true,
        killMode: 'true' as const,
        removeMode: 'true' as const,
        outcome: 'detached',
        expectedMessage: 'side task detached (caller disconnected)',
      },
    ])(
      'reaps a side task ($label) when the caller disconnects mid-create',
      async ({ attached, killMode, removeMode, outcome, expectedMessage }) => {
        // Same predicate as the post-spawn reap. A fresh child is killed,
        // removed and dropped from the catalog; an already-attached caller
        // is detached instead, so its attach ref does not stay registered
        // forever. A refused kill means the task is still in use — adopted
        // in the window, or the runtime is draining — so its transcript and
        // catalog entry must survive; a refused or throwing removal after a
        // successful kill keeps the transcript without bumping the catalog and
        // names the stage that failed rather than claiming a reap or a failed
        // kill.
        let createStarted!: () => void;
        const started = new Promise<void>((r) => {
          createStarted = r;
        });
        let releaseCreate!: () => void;
        const gate = new Promise<void>((r) => {
          releaseCreate = r;
        });
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
          killImpl: async () => {
            if (killMode === 'throw') throw new Error('bridge kill boom');
            return killMode === 'true';
          },
          // A refused kill with nobody attached is the drain shape: the
          // record must not claim a second client.
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 0,
            hasActivePrompt: false,
          }),
        });
        bridge.createSideTaskSession = vi.fn(async () => {
          createStarted();
          await gate;
          return {
            sessionId: 'side-task-disconnected',
            workspaceCwd: WS_BOUND,
            attached,
            clientId: 'client-side-task',
            state: {},
          };
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'side-task-disconnect',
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
        const revisionBefore = bridge.getSessionCatalogVersion().revision;
        const removeSpy = vi
          .spyOn(SessionService.prototype, 'removeSession')
          .mockImplementation(async () => {
            if (removeMode === 'throw') throw new Error('store write boom');
            return removeMode === 'true';
          });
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
          const body = JSON.stringify({ name: 'follow-up' });
          const httpReq = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/session/source-session/side-task',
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
          releaseCreate();
          if (attached) {
            await vi.waitFor(() =>
              expect(bridge.detachCalls.map((c) => c.sessionId)).toContain(
                'side-task-disconnected',
              ),
            );
            expect(bridge.killCalls).toEqual([]);
          } else {
            await vi.waitFor(() =>
              expect(bridge.killCalls.map((c) => c.sessionId)).toContain(
                'side-task-disconnected',
              ),
            );
            if (killMode === 'true') {
              // The kill alone is not the cleanup: the persisted directory
              // must go too, or a disconnected caller leaves it behind.
              await vi.waitFor(() =>
                expect(removeSpy).toHaveBeenCalledWith(
                  'side-task-disconnected',
                ),
              );
            }
          }
          // The outcome line is the last step of every arm, so waiting on it
          // also settles the assertions below that expect nothing happened.
          const expectedCtx: Record<string, unknown> = {
            sessionId: 'side-task-disconnected',
            outcome,
          };
          if (outcome === 'kept') expectedCtx['clientCount'] = 0;
          if (outcome === 'failed') expectedCtx['error'] = 'bridge kill boom';
          if (outcome === 'transcript-removal-failed') {
            expectedCtx['error'] = 'store write boom';
          }
          await vi.waitFor(() =>
            expectReleaseRecord(
              daemonLog,
              expectedMessage,
              expectedCtx,
              outcome,
            ),
          );
          if (outcome !== 'removed') {
            expect(daemonLog.info.mock.calls.map((c) => c[0])).not.toContain(
              'side task reaped (caller disconnected)',
            );
            expect(daemonLog.warn.mock.calls.map((c) => c[0])).not.toContain(
              'side task reaped (caller disconnected)',
            );
          }
          if (killMode !== 'true' && !attached) {
            expect(removeSpy).not.toHaveBeenCalled();
          }
          expect(bridge.getSessionCatalogVersion().revision).toBe(
            revisionBefore + (outcome === 'removed' ? 1 : 0),
          );
        } finally {
          releaseCreate();
          removeSpy.mockRestore();
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );

    it('rolls back a non-attached side task (kill, remove, catalog mark) when the generation closes mid-create', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const bridge = fakeBridge();
      bridge.createSideTaskSession = vi.fn(async () => {
        // The runtime generation closes between create and the post-create
        // assertion — the route must roll the fresh side task back.
        generationGuard.close();
        return {
          sessionId: 'side-task-rollback',
          workspaceCwd: WS_BOUND,
          attached: false,
          clientId: 'client-side-task',
          state: {},
          liveJournal: [],
        };
      });
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'side-task-rollback-ws',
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
      const revisionBefore = bridge.getSessionCatalogVersion().revision;
      const removeSpy = vi
        .spyOn(SessionService.prototype, 'removeSession')
        .mockResolvedValue(true);

      try {
        const res = await request(app)
          .post('/session/source-session/side-task')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ name: 'follow-up' });

        expect(res.status).toBe(503);
        expect(res.body.code).toBe('workspace_runtime_unavailable');
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'side-task-rollback',
            opts: { requireZeroAttaches: true },
          },
        ]);
        expect(removeSpy).toHaveBeenCalledWith('side-task-rollback');
        // Rolling the fresh side task out of the catalog must advance the
        // catalog clock for version-watching clients.
        expect(bridge.getSessionCatalogVersion().revision).toBe(
          revisionBefore + 1,
        );
      } finally {
        removeSpy.mockRestore();
      }
    });
  });

  describe('POST /session/:id/fork', () => {
    it('does not launch through a closed runtime generation', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      generationGuard.close();
      const bridge = fakeBridge();
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'fork-primary',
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
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: 'review the current code' });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
      expect(bridge.forkCalls).toEqual([]);
    });

    it('202 with directive and client identity on success', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ directive: 'review the current code' });

      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        sessionId: 'session-A',
        description: 'review the current code',
        launched: true,
      });
      expect(bridge.forkCalls).toEqual([
        {
          sessionId: 'session-A',
          directive: 'review the current code',
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('400 when directive is missing or empty', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const missing = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe('missing_directive');

      const empty = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: '   ' });
      expect(empty.status).toBe(400);
      expect(empty.body.code).toBe('missing_directive');
      expect(bridge.forkCalls).toEqual([]);
    });

    it('404 when bridge throws SessionNotFoundError', async () => {
      const bridge = fakeBridge({
        launchSessionForkAgentImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/missing/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: 'review the current code' });

      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('409 when bridge reports the session is busy', async () => {
      const bridge = fakeBridge({
        launchSessionForkAgentImpl: async (sessionId) => {
          throw new SessionBusyError(
            sessionId,
            'Cannot fork while a response or tool call is in progress',
          );
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: 'review the current code' });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'session_busy',
        sessionId: 'session-A',
      });
      expect(res.headers['retry-after']).toBe('5');
    });
  });

  describe('GET /session/:id/tasks?includeSubSessions=true', () => {
    const appWithOutgoing = (
      listOutgoing: SubSessionLauncher['listOutgoing'],
    ) => {
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge({
          sessionTasksImpl: async (sessionId) => ({
            v: 1,
            sessionId,
            now: 5_000,
            tasks: [],
          }),
        }),
      });
      (
        app.locals as {
          subSessionLauncherFor?: () => Partial<SubSessionLauncher> | undefined;
        }
      ).subSessionLauncherFor = () => ({ listOutgoing });
      return app;
    };
    const get = (app: ReturnType<typeof createServeApp>, query = '') =>
      request(app)
        .get(`/session/session-A/tasks${query}`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

    it('lists the sends the daemon reports back beside the child tasks', async () => {
      const listOutgoing = vi.fn(() => [
        {
          id: 'kid',
          sessionId: 'kid',
          workspaceCwd: '/work/b',
          label: 'look',
          status: 'running' as const,
          startTime: 1_000,
          byPerson: true,
        },
        {
          id: 'kid:p2',
          sessionId: 'kid',
          workspaceCwd: '/work/b',
          label: 'again',
          status: 'completed' as const,
          startTime: 2_000,
          endTime: 2_500,
          byPerson: false,
        },
      ]);
      const res = await get(
        appWithOutgoing(listOutgoing),
        '?includeSubSessions=true',
      );
      expect(res.status).toBe(200);
      expect(listOutgoing).toHaveBeenCalledWith('session-A');
      expect(res.body.tasks).toEqual([]);
      expect(res.body.subSessions).toEqual([
        expect.objectContaining({
          kind: 'session',
          id: 'kid',
          runtimeMs: 4_000,
        }),
        expect.objectContaining({ id: 'kid:p2', runtimeMs: 500 }),
      ]);
    });

    it('lists launches on a linked daemon only to clients that ask for them', async () => {
      const listOutgoing = vi.fn(() => [
        {
          id: 'here',
          sessionId: 'here',
          workspaceCwd: '/work/b',
          label: 'local',
          status: 'running' as const,
          startTime: 1_000,
          byPerson: false,
          waitingForInput: false,
        },
        {
          id: 'there',
          sessionId: 'there',
          workspaceCwd: '/srv/b',
          label: 'remote',
          status: 'running' as const,
          startTime: 1_000,
          byPerson: false,
          waitingForInput: false,
          daemonLink: 'devbox',
        },
      ]);
      const app = appWithOutgoing(listOutgoing);
      const legacy = await get(app, '?includeSubSessions=true');
      expect(
        legacy.body.subSessions.map((task: { id: string }) => task.id),
      ).toEqual(['here']);
      const current = await get(
        app,
        '?includeSubSessions=true&includeRemoteSubSessions=true',
      );
      expect(current.body.subSessions).toEqual([
        expect.objectContaining({ id: 'here' }),
        expect.objectContaining({ id: 'there', daemonLink: 'devbox' }),
      ]);
    });

    it('leaves them out unless asked', async () => {
      const listOutgoing = vi.fn(() => []);
      const res = await get(appWithOutgoing(listOutgoing));
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('subSessions');
      expect(listOutgoing).not.toHaveBeenCalled();
    });
  });

  describe('POST /session/:id/sub-sessions', () => {
    const appWithLauncher = (
      launchForPerson: SubSessionLauncher['launchForPerson'] | undefined,
    ) => {
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge(),
      });
      (
        app.locals as {
          subSessionLauncherFor?: () => Partial<SubSessionLauncher> | undefined;
        }
      ).subSessionLauncherFor = () =>
        launchForPerson ? { launchForPerson } : undefined;
      return app;
    };
    const post = (app: ReturnType<typeof createServeApp>, body: object) =>
      request(app)
        .post('/session/session-A/sub-sessions')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send(body);

    it('202 runs the send on the caller launcher with the open session as caller', async () => {
      const launchForPerson = vi.fn(async () => ({
        sessionId: 'kid',
        workspaceCwd: '/work/b',
        taskId: 'kid:p1',
        result: 'not returned',
      }));
      const res = await post(appWithLauncher(launchForPerson), {
        prompt: '  look  ',
        workspace: '/work/b',
        targetSessionId: 'kid',
      });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        sessionId: 'kid',
        workspaceCwd: '/work/b',
        taskId: 'kid:p1',
      });
      expect(launchForPerson).toHaveBeenCalledWith({
        callerSessionId: 'session-A',
        prompt: 'look',
        workspace: '/work/b',
        sessionId: 'kid',
      });
    });

    it.each([
      [{}, 'invalid_sub_session_prompt'],
      [{ prompt: 'p', daemon: null }, 'invalid_sub_session_daemon'],
      [{ prompt: 'p', daemon: 'bad link' }, 'invalid_sub_session_daemon'],
      [{ prompt: 'p', daemon: 'devbox' }, 'invalid_sub_session_workspace'],
      [
        {
          prompt: 'p',
          daemon: 'devbox',
          workspace: 'repo',
          targetSessionId: 'bad',
        },
        'invalid_sub_session_target',
      ],
      [{ prompt: '   ' }, 'invalid_sub_session_prompt'],
      [{ prompt: 'p', workspace: 'a\nb' }, 'invalid_sub_session_workspace'],
      [{ prompt: 'p', workspace: 7 }, 'invalid_sub_session_workspace'],
      [{ prompt: 'p', targetSessionId: '' }, 'invalid_sub_session_target'],
    ])('400 for %j', async (body, code) => {
      const launchForPerson = vi.fn();
      const res = await post(appWithLauncher(launchForPerson), body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(code);
      expect(launchForPerson).not.toHaveBeenCalled();
    });

    it("409 carries the launcher's refusal", async () => {
      const res = await post(
        appWithLauncher(async () => {
          throw new Error('Workspace /work/b is not trusted.');
        }),
        { prompt: 'p', workspace: '/work/b' },
      );
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'sub_session_send_refused',
        error: 'Workspace /work/b is not trusted.',
      });
    });

    it('keeps the usual status for typed errors', async () => {
      const res = await post(
        appWithLauncher(async () => {
          throw new SessionNotFoundError('session-A');
        }),
        { prompt: 'p' },
      );
      expect(res.status).toBe(404);
    });

    it('501 when the runtime has no launcher', async () => {
      const res = await post(appWithLauncher(undefined), { prompt: 'p' });
      expect(res.status).toBe(501);
      expect(res.body.code).toBe('sub_session_send_unavailable');
    });
  });

  describe('POST /session/:id/cd', () => {
    it('returns 503 when the generation closes during changeSessionCwd', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const bridge = fakeBridge({
        changeSessionCwdImpl: async (sessionId, req) => {
          generationGuard.close();
          return {
            sessionId,
            previousCwd: '/fake/previous',
            newCwd: req.path,
            warnings: [],
          };
        },
      });
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'cd-primary',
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
        .post('/session/cd-session/cd')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ path: `${WS_BOUND}/subdir` });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
      expect(bridge.changeSessionCwdCalls).toHaveLength(1);
    });
  });

  describe('POST /session/:id/language', () => {
    it('200 with language result on success', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh', syncOutputLanguage: true });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        language: 'zh',
        outputLanguage: 'Chinese',
        refreshed: true,
      });
      expect(bridge.setLanguageCalls).toHaveLength(1);
      expect(bridge.setLanguageCalls[0]).toMatchObject({
        sessionId: 'session-A',
        params: { language: 'zh', syncOutputLanguage: true },
      });
    });

    it('syncOutputLanguage defaults to false when omitted', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'en' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        language: 'en',
        outputLanguage: null,
        refreshed: false,
      });
      expect(bridge.setLanguageCalls[0]?.params.syncOutputLanguage).toBe(false);
    });

    it('passes client identity context into the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ language: 'ja' });
      expect(res.status).toBe(200);
      expect(bridge.setLanguageCalls[0]?.context).toEqual({
        clientId: 'client-1',
      });
    });

    it('400 on missing or invalid language code', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const missing = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe('invalid_language');
      expect(missing.body.allowed).toContain('zh');
      expect(missing.body.allowed).toContain('auto');

      const unknown = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'xx-invalid' });
      expect(unknown.status).toBe(400);
      expect(bridge.setLanguageCalls).toHaveLength(0);
    });

    it('400 when syncOutputLanguage is non-boolean', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh', syncOutputLanguage: 'yes' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_sync_flag');
      expect(bridge.setLanguageCalls).toHaveLength(0);
    });

    it('404 when bridge reports unknown session', async () => {
      const bridge = fakeBridge({
        setLanguageImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/missing/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh' });
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('500 when bridge throws an unexpected error', async () => {
      const bridge = fakeBridge({
        setLanguageImpl: async () => {
          throw new Error('unexpected failure');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh' });
      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({ error: expect.any(String) });
    });
  });

  describe('POST /language', () => {
    it('accepts a client id known only to a secondary runtime', async () => {
      const primaryBridge = Object.assign(fakeBridge(), {
        setUserLanguage: vi.fn().mockResolvedValue({
          language: 'zh',
          sessions: 0,
          failed: 0,
        }),
      });
      const secondaryBridge = Object.assign(
        fakeBridge({ knownClientIds: ['secondary-client'] }),
        {
          setUserLanguage: vi.fn().mockResolvedValue({
            language: 'zh',
            sessions: 0,
            failed: 0,
          }),
        },
      );
      const workspaceRegistry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary-id',
          workspaceCwd: '/workspace/secondary',
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        bridge: primaryBridge,
        workspaceRegistry,
        persistSetting: vi.fn().mockResolvedValue(undefined),
      });

      const res = await request(app)
        .post('/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'secondary-client')
        .send({ language: 'zh' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ language: 'zh' });
    });

    it('is not registered when settings persistence is unavailable', async () => {
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge(),
      });

      const res = await request(app)
        .post('/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh' });

      expect(res.status).toBe(404);
    });
  });

  describe('session limit (chiga0 Rec 3 — --max-sessions)', () => {
    it('503 + Retry-After + structured error when bridge throws SessionLimitExceededError', async () => {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new SessionLimitExceededError(20);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toMatchObject({
        code: 'session_limit_exceeded',
        limit: 20,
        scope: 'workspace',
      });
    });

    it('503 + Retry-After + total scope and daemon log when bridge throws TotalSessionLimitExceededError', async () => {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new TotalSessionLimitExceededError(10);
        },
      });
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        daemonLog,
      });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toMatchObject({
        code: 'session_limit_exceeded',
        limit: 10,
        scope: 'total',
      });
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'total session admission rejected',
        expect.objectContaining({
          route: 'POST /session',
          limit: 10,
          scope: 'total',
        }),
      );
    });

    it('503 + Retry-After 15 + readings and daemon log when bridge throws SystemOverloadedError', async () => {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw Object.assign(new SystemOverloadedError('cpu_load', 2.5, 120), {
            operation: 'spawn',
            workspaceCwd: '/work/a',
            sourceSessionId: 'sess-src',
          });
        },
      });
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        daemonLog,
      });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('15');
      expect(res.body).toMatchObject({
        code: 'system_overloaded',
        reason: 'cpu_load',
        loadRatio: 2.5,
        eventLoopLagP99Ms: 120,
      });
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'load admission rejected',
        expect.objectContaining({
          route: 'POST /session',
          reason: 'cpu_load',
          loadRatio: 2.5,
          eventLoopLagP99Ms: 120,
          operation: 'spawn',
          workspaceCwd: '/work/a',
          sourceSessionId: 'sess-src',
        }),
      );
    });
  });
});
