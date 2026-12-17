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
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { listWorkspaceSessionsForResponse } from './server.js';
import { SessionService } from '@qwen-code/qwen-code-core';
import { createWorkspaceRegistry } from './workspace-registry.js';
import {
  useSessionRuntime,
  writeStoredSession,
} from './__tests__/server-session-fixture.js';

describe('createServeApp', () => {
  describe('GET /workspace/:id/sessions', () => {
    useSessionRuntime('qwen-serve-sessions-');

    it('returns the list returned by the bridge', async () => {
      // #3803 §02 (commit 0c6e963cd): the route now rejects
      // cross-workspace queries with 400 workspace_mismatch (so
      // orchestrators don't mistake "no sessions here" for
      // "workspace is idle"). Bind the daemon to the same workspace
      // we'll query so the happy path runs.
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 's-1',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
          {
            sessionId: 's-2',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:01:00.000Z',
            clientCount: 0,
            hasActivePrompt: true,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(2);
      expect(res.body.sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: 's-1',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            isArchived: false,
          }),
          expect.objectContaining({
            sessionId: 's-2',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:01:00.000Z',
            clientCount: 0,
            hasActivePrompt: true,
            isArchived: false,
          }),
        ]),
      );
      expect(bridge.listCalls).toEqual([WS_BOUND]);
    });

    it('returns runtime state and pending interaction details', async () => {
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 's-pending',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: true,
            isWaitingForPermission: true,
            pendingInteractionCount: 1,
            hasTurnError: true,
            turnError: { message: 'internal path: /private/workspace' },
            pendingInteractions: [
              {
                requestId: 'request-1',
                kind: 'permission',
                createdAt: '2026-05-17T12:00:01.000Z',
                action: { input: { command: 'secret command' } },
                options: [],
              },
            ],
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.sessions).toEqual([
        expect.objectContaining({
          sessionId: 's-pending',
          isWaitingForPermission: true,
          pendingInteractionCount: 1,
          turnError: { message: 'internal path: /private/workspace' },
          pendingInteractions: [
            expect.objectContaining({
              requestId: 'request-1',
              action: { input: { command: 'secret command' } },
            }),
          ],
        }),
      ]);
    });

    it('supports plural /workspaces/:workspace/sessions for non-primary live sessions', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 's-secondary',
            workspaceCwd: WS_DIFFERENT,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ],
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: registry },
      );

      const res = await request(app)
        .get('/workspaces/ws-secondary/sessions')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.sessions).toEqual([
        expect.objectContaining({
          sessionId: 's-secondary',
          workspaceCwd: WS_DIFFERENT,
        }),
      ]);
      expect(primaryBridge.listCalls).toEqual([]);
      expect(secondaryBridge.listCalls).toEqual([WS_DIFFERENT]);
    });

    it('cancels the trusted-secondary persisted preflight when the request disconnects', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'preflight-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'preflight-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          trusted: true,
          bridge: secondaryBridge,
        }),
      ]);
      let preflightSignal: AbortSignal | undefined;
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockImplementation(async (options) => {
          preflightSignal = options.signal;
          await new Promise<void>((_resolve, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => reject(options.signal?.reason),
              { once: true },
            );
          });
          return { items: [], nextCursor: undefined, hasMore: false };
        });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: registry },
      );
      const catalogRequest = request(app)
        .get('/workspaces/preflight-secondary/sessions')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      catalogRequest.end(() => undefined);

      try {
        await vi.waitFor(() => expect(preflightSignal).toBeDefined());
        expect(listSessionsSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            archiveState: 'active',
            forCatalog: true,
            signal: preflightSignal,
            excludeSourceTypes: ['agent-host', 'agent'],
          }),
        );
        catalogRequest.abort();
        await vi.waitFor(() => expect(preflightSignal?.aborted).toBe(true));
        expect(secondaryBridge.listCalls).toEqual([]);
      } finally {
        listSessionsSpy.mockRestore();
      }
    });

    it('includes persisted sessions from the CLI session store', async () => {
      const storedOnlyId = '550e8400-e29b-41d4-a716-446655440000';
      const liveAndStoredId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      await writeStoredSession({
        sessionId: storedOnlyId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored only prompt',
        mtime: new Date('2026-05-17T12:10:00.000Z'),
        customTitle: 'Manual title',
        titleSource: 'manual',
      });
      await writeStoredSession({
        sessionId: liveAndStoredId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:01:00.000Z',
        prompt: 'stored live prompt',
        mtime: new Date('2026-05-17T12:11:00.000Z'),
      });

      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: liveAndStoredId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:01:00.000Z',
            displayName: 'Live display name',
            clientCount: 3,
            hasActivePrompt: true,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(2);
      expect(res.body.sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: storedOnlyId,
            workspaceCwd: WS_BOUND,
            displayName: 'Manual title',
            titleSource: 'manual',
            clientCount: 0,
            hasActivePrompt: false,
          }),
          expect.objectContaining({
            sessionId: liveAndStoredId,
            workspaceCwd: WS_BOUND,
            displayName: 'Live display name',
            clientCount: 3,
            hasActivePrompt: true,
          }),
        ]),
      );
      expect(bridge.listCalls).toEqual([WS_BOUND]);
    });

    it('preserves persisted createdAt when a live entry exists', async () => {
      const sessionId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:01:00.000Z',
        prompt: 'stored live prompt',
        mtime: new Date('2026-05-17T12:11:00.000Z'),
      });

      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:30:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.sessions).toEqual([
        expect.objectContaining({
          sessionId,
          createdAt: '2026-05-17T12:01:00.000Z',
          updatedAt: '2026-05-17T12:11:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      ]);
    });

    it('keeps persisted source metadata paired during a live merge', async () => {
      const sessionId = 'f47ac10b-58cc-4372-a567-0e02b2c3d480';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:01:00.000Z',
        prompt: 'stored source',
        mtime: new Date('2026-05-17T12:11:00.000Z'),
        sourceType: 'scheduled_task',
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:30:00.000Z',
            sourceType: 'api',
            sourceId: 'request-456',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.sessions[0]).toMatchObject({
        sourceType: 'scheduled_task',
      });
      expect(res.body.sessions[0]).not.toHaveProperty('sourceId');
    });

    it('returns an empty array when no sessions exist for the workspace', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ sessions: [] });
    });

    it('returns nextCursor when more persisted sessions exist', async () => {
      const pageSize = 3;
      const total = 5;
      for (let i = 0; i < total; i++) {
        const id = `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`;
        await writeStoredSession({
          sessionId: id,
          cwd: WS_BOUND,
          timestamp: `2026-05-17T12:0${i}:00.000Z`,
          prompt: `prompt ${i}`,
          mtime: new Date(`2026-05-17T12:1${i}:00.000Z`),
        });
      }
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=${pageSize}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(pageSize);
      expect(res.body.nextCursor).toBeDefined();
    });

    it('paginates with cursor query param', async () => {
      const total = 5;
      for (let i = 0; i < total; i++) {
        const id = `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`;
        await writeStoredSession({
          sessionId: id,
          cwd: WS_BOUND,
          timestamp: `2026-05-17T12:0${i}:00.000Z`,
          prompt: `prompt ${i}`,
          mtime: new Date(`2026-05-17T12:1${i}:00.000Z`),
        });
      }
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );

      const page1 = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=3`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(page1.status).toBe(200);
      expect(page1.body.sessions).toHaveLength(3);
      expect(page1.body.nextCursor).toBeDefined();

      const page2 = await request(app)
        .get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=3&cursor=${page1.body.nextCursor}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(page2.status).toBe(200);
      expect(page2.body.sessions).toHaveLength(2);
      expect(page2.body.nextCursor).toBeUndefined();

      const page1Ids = page1.body.sessions.map(
        (s: { sessionId: string }) => s.sessionId,
      );
      const page2Ids = page2.body.sessions.map(
        (s: { sessionId: string }) => s.sessionId,
      );
      const overlap = page1Ids.filter((id: string) => page2Ids.includes(id));
      expect(overlap).toHaveLength(0);
    });

    it('lists archived sessions without merging live sessions', async () => {
      for (let i = 0; i < 3; i++) {
        await writeStoredSession({
          sessionId: `650e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`,
          cwd: WS_BOUND,
          timestamp: `2026-05-17T13:0${i}:00.000Z`,
          prompt: `archived prompt ${i}`,
          mtime: new Date(`2026-05-17T13:1${i}:00.000Z`),
          state: 'archived',
        });
      }
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'live-only',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T14:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: true,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?archiveState=archived&size=2`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(2);
      expect(res.body.nextCursor).toBeDefined();
      expect(
        res.body.sessions.map(
          (session: { sessionId: string }) => session.sessionId,
        ),
      ).not.toContain('live-only');
      expect(
        res.body.sessions.every(
          (session: { isArchived?: boolean }) => session.isArchived === true,
        ),
      ).toBe(true);
    });

    it('rejects invalid archiveState values', async () => {
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge(), boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?archiveState=all`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_archive_state',
      });
    });

    it('serves the advertised batch catalog through the daemon middleware', async () => {
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        {
          bridge: fakeBridge(),
          boundWorkspace: WS_BOUND,
          primaryWorkspaceTrusted: true,
        },
      );
      const result = await request(app)
        .post('/sessions/catalog')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ workspaces: 'all' });
      expect(result.status).toBe(200);
      expect(result.body.workspaces).toEqual([
        expect.objectContaining({
          workspace: WS_BOUND,
          cwd: WS_BOUND,
          sessions: [],
        }),
      ]);
      expect(result.body.workspaces[0].workspaceId).toEqual(expect.any(String));
    });

    it('merges live sessions only on first page (no cursor)', async () => {
      const storedId = '550e8400-e29b-41d4-a716-446655440000';
      await writeStoredSession({
        sessionId: storedId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:10:00.000Z'),
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'live-only',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:30:00.000Z',
            clientCount: 1,
            hasActivePrompt: true,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );

      const firstPage = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(firstPage.status).toBe(200);
      const ids = firstPage.body.sessions.map(
        (s: { sessionId: string }) => s.sessionId,
      );
      expect(ids).toContain('live-only');

      const cursoredPage = await request(app)
        .get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?cursor=${String(Date.now() + 100000)}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(cursoredPage.status).toBe(200);
      const cursoredIds = cursoredPage.body.sessions.map(
        (s: { sessionId: string }) => s.sessionId,
      );
      expect(cursoredIds).not.toContain('live-only');
    });

    it('includes a live-only session on an untruncated first page even if it persists to disk between the scan and the existence check', async () => {
      // Regression test: a live session's first persisted write (e.g. a
      // `displayName` update via the sessionTitle ext method) can land on
      // disk between `sessionService.listSessions()` (the persisted scan)
      // and the later `sessionService.sessionExists()` check used to avoid
      // cross-page duplicates. That race used to silently drop the session
      // from the response instead of merging it in.
      const sessionExistsSpy = vi
        .spyOn(SessionService.prototype, 'sessionExists')
        .mockResolvedValue(true);
      try {
        const bridge = fakeBridge({
          listImpl: () => [
            {
              sessionId: 'live-only',
              workspaceCwd: WS_BOUND,
              displayName: 'Integration Test Session',
              createdAt: '2026-05-17T12:30:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
            },
          ],
        });

        const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

        const live = result.sessions.find((s) => s.sessionId === 'live-only');
        expect(live).toBeDefined();
        expect(live?.displayName).toBe('Integration Test Session');
      } finally {
        sessionExistsSpy.mockRestore();
      }
    });

    it('merges the later valid activity timestamp for a session that is both live and persisted', async () => {
      // The bridge watermark and the transcript mtime are different
      // authorities. Preferring the live value blindly would move the row
      // backward whenever an asynchronous transcript write lands afterwards.
      const id = '550e8400-e29b-41d4-a716-446655441001';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const liveSummary = (updatedAt: string | undefined) => ({
        sessionId: id,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        clientCount: 1,
        hasActivePrompt: false,
      });
      const activityOf = async (updatedAt: string | undefined) => {
        const result = await listWorkspaceSessionsForResponse(
          fakeBridge({ listImpl: () => [liveSummary(updatedAt)] }),
          WS_BOUND,
        );
        return result.sessions.find((s) => s.sessionId === id)?.updatedAt;
      };

      // Live terminal newer than the mtime: the live value wins.
      expect(await activityOf('2026-05-17T12:00:09.000Z')).toBe(
        '2026-05-17T12:00:09.000Z',
      );
      // Persisted write newer than the terminal: no regression.
      expect(await activityOf('2026-05-17T12:00:01.000Z')).toBe(
        '2026-05-17T12:00:05.000Z',
      );
      // An absent or unparseable live value never displaces a valid one.
      expect(await activityOf(undefined)).toBe('2026-05-17T12:00:05.000Z');
      expect(await activityOf('not-a-timestamp')).toBe(
        '2026-05-17T12:00:05.000Z',
      );
    });

    it.each(['abc', '-1', 'Infinity', '9007199254740992', '   '])(
      '400 invalid_cursor when cursor is not valid: %s',
      async (cursor) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, boundWorkspace: WS_BOUND },
        );
        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?cursor=${encodeURIComponent(cursor)}`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_cursor');
      },
    );

    it('accepts fractional mtime cursor values', async () => {
      const id = '550e8400-e29b-41d4-a716-446655440000';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '1970-01-01T00:16:39.000Z',
        prompt: 'stored prompt',
        mtime: new Date('1970-01-01T00:16:39.000Z'),
      });
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?cursor=1000123.456`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(1);
      expect(res.body.sessions[0].sessionId).toBe(id);
    });
  });
});
