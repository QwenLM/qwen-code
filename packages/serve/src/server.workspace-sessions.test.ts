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
  deferred,
  mockWt,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { listWorkspaceSessionsForResponse } from './server.js';
import * as sessionListEtag from './server/session-list-etag.js';
import * as qwenCore from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core';
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import { createWorkspaceRegistry } from './workspace-registry.js';
import {
  useSessionRuntime,
  writeStoredSession,
  runtimeDir,
} from './__tests__/server-session-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trace } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import { SessionNotFoundError } from './acp-session-bridge.js';
import type { BridgeSessionSummary } from './acp-session-bridge.js';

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

describe('createServeApp workspace session catalog scans', () => {
  describe('GET /workspace/:id/sessions', () => {
    useSessionRuntime('qwen-serve-sessions-');

    it('applies fractional cursor values without truncating to integer milliseconds', async () => {
      const aboveCursorId = '550e8400-e29b-41d4-a716-446655440901';
      const belowCursorId = '550e8400-e29b-41d4-a716-446655440902';
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockResolvedValue({
          items: [
            {
              sessionId: aboveCursorId,
              cwd: WS_BOUND,
              startTime: '2026-05-17T12:00:00.000Z',
              mtime: 1000123.5,
              prompt: 'above',
              filePath: `/tmp/${aboveCursorId}.jsonl`,
            },
            {
              sessionId: belowCursorId,
              cwd: WS_BOUND,
              startTime: '2026-05-17T12:00:00.000Z',
              mtime: 1000123.4,
              prompt: 'below',
              filePath: `/tmp/${belowCursorId}.jsonl`,
            },
          ],
          nextCursor: undefined,
          hasMore: false,
        });

      try {
        const page = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { cursor: '1000123.456' },
        );

        expect(page.sessions.map((s) => s.sessionId)).toEqual([belowCursorId]);
      } finally {
        listSessionsSpy.mockRestore();
      }
    });

    it('lists organized sessions pinned first and filters by custom group', async () => {
      const olderPinnedId = '550e8400-e29b-41d4-a716-446655440000';
      const newerId = '550e8400-e29b-41d4-a716-446655440001';
      await writeStoredSession({
        sessionId: olderPinnedId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'older pinned',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      await writeStoredSession({
        sessionId: newerId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T13:00:00.000Z',
        prompt: 'newer unpinned',
        mtime: new Date('2026-05-17T13:00:00.000Z'),
      });
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND, token: 'secret' },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const auth = (req: request.Test): request.Test =>
        req
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret');

      const groupRes = await auth(
        request(app).post(
          `/workspace/${encodeURIComponent(WS_BOUND)}/session-groups`,
        ),
      ).send({ name: 'Frontend', color: 'blue' });
      expect(groupRes.status).toBe(201);
      const groupId = groupRes.body.group.id as string;

      const organizationRes = await auth(
        request(app).patch(`/session/${olderPinnedId}/organization`),
      ).send({ isPinned: true, groupId });
      expect(organizationRes.status).toBe(200);

      const organized = await auth(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=all`,
        ),
      );
      expect(organized.status).toBe(200);
      expect(
        organized.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual([olderPinnedId, newerId]);
      expect(organized.body.sessions[0]).toMatchObject({
        sessionId: olderPinnedId,
        isPinned: true,
        groupId,
      });

      const filtered = await auth(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=${encodeURIComponent(groupId)}`,
        ),
      );
      expect(filtered.status).toBe(200);
      expect(filtered.body.sessions).toEqual([
        expect.objectContaining({ sessionId: olderPinnedId, groupId }),
      ]);
    });

    it('single-flights persisted catalogs across query variants and refreshes live state', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440010';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored session',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
        sourceType: 'web_shell',
      });
      let clientCount = 1;
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            displayName: `live-${clientCount}`,
            clientCount,
            hasActivePrompt: clientCount > 1,
          },
        ],
      });
      const listSessionsSpy = vi.spyOn(
        SessionService.prototype,
        'listSessions',
      );
      const readSidecar = vi.fn(async () => ({
        slug: 'catalog-worktree',
        worktreePath: `${WS_BOUND}/.qwen/worktrees/catalog-worktree`,
        worktreeBranch: 'worktree-catalog-worktree',
        originalCwd: WS_BOUND,
        originalBranch: 'main',
        originalHeadCommit: 'abc123',
      }));
      const readMarker = vi.fn(async () => sessionId);
      mockWt.readSidecar = readSidecar;
      mockWt.readMarkerLenient = readMarker;

      try {
        const readOptions = { runtimeBaseDir: runtimeDir };
        const [all, pinned, sourced] = await Promise.all([
          listWorkspaceSessionsForResponse(
            bridge,
            WS_BOUND,
            { view: 'organized', group: 'all' },
            readOptions,
          ),
          listWorkspaceSessionsForResponse(
            bridge,
            WS_BOUND,
            { view: 'organized', group: 'pinned' },
            readOptions,
          ),
          listWorkspaceSessionsForResponse(
            bridge,
            WS_BOUND,
            { sourceType: 'web_shell' },
            readOptions,
          ),
        ]);

        expect(all.sessions).toEqual([
          expect.objectContaining({ sessionId, clientCount: 1 }),
        ]);
        expect(pinned.sessions).toEqual([]);
        expect(sourced.sessions).toEqual([
          expect.objectContaining({
            sessionId,
            clientCount: 1,
            worktree: expect.objectContaining({ slug: 'catalog-worktree' }),
          }),
        ]);
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
        expect(readSidecar).toHaveBeenCalledTimes(1);
        expect(readMarker).toHaveBeenCalledTimes(1);

        sourced.sessions[0]!.worktree!.slug = 'request-local-change';
        await new qwenCore.SessionOrganizationService(
          WS_BOUND,
        ).updateSessionOrganization(sessionId, { isPinned: true });
        clientCount = 2;
        const warm = await listWorkspaceSessionsForResponse(
          bridge,
          WS_BOUND,
          { view: 'organized', group: 'all' },
          readOptions,
        );
        expect(warm.sessions).toEqual([
          expect.objectContaining({
            sessionId,
            displayName: 'live-2',
            clientCount: 2,
            hasActivePrompt: true,
            isPinned: true,
            worktree: expect.objectContaining({ slug: 'catalog-worktree' }),
          }),
        ]);
        // A pending filesystem notification can invalidate the catalog before
        // the next view. The worktree sidecar must be revalidated either way.
        expect(readSidecar).toHaveBeenCalledTimes(2);
      } finally {
        listSessionsSpy.mockRestore();
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
      }
    });

    it('does not enrich a worktree sidecar owned by another session', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440011';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:30:00.000Z',
        prompt: 'reowned worktree',
        mtime: new Date('2026-05-17T12:30:00.000Z'),
        sourceType: 'web_shell',
        runtimeBaseDir: runtimeDir,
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
      mockWt.readSidecar = vi.fn(async () => ({
        slug: 'reowned',
        worktreePath: `${WS_BOUND}/.qwen/worktrees/reowned`,
        worktreeBranch: 'worktree-reowned',
        originalCwd: WS_BOUND,
        originalBranch: 'main',
        originalHeadCommit: 'abc123',
      }));
      mockWt.readMarkerLenient = vi.fn(async () => 'another-session');

      try {
        const result = await listWorkspaceSessionsForResponse(
          bridge,
          WS_BOUND,
          {},
          { runtimeBaseDir: runtimeDir },
        );

        expect(result.sessions).toEqual([
          expect.objectContaining({ sessionId }),
        ]);
        expect(result.sessions[0]).not.toHaveProperty('worktree');
        // A historical missing checkout needs an ownership reread before
        // considering its snapshot, but must not be enriched for this owner.
        expect(mockWt.readSidecar).toHaveBeenCalledTimes(2);
        expect(mockWt.readMarkerLenient).toHaveBeenCalledOnce();
      } finally {
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
      }
    });

    it('cancels one organized waiter without aborting the shared catalog scan', async () => {
      const scan = deferred<{
        items: SessionListItem[];
        nextCursor: undefined;
        hasMore: false;
      }>();
      let loadSignal: AbortSignal | undefined;
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockImplementation(async (options) => {
          loadSignal = options.signal;
          return scan.promise;
        });
      const controller = new AbortController();
      const reason = new Error('first REST waiter disconnected');
      const readOptions = {
        runtimeBaseDir: path.join(runtimeDir, 'cancel-one-waiter'),
      };

      try {
        const leader = listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { view: 'organized' },
          { ...readOptions, signal: controller.signal },
        );
        const follower = listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { sourceType: 'default' },
          readOptions,
        );
        await vi.waitFor(() => expect(loadSignal).toBeDefined());

        controller.abort(reason);
        await expect(leader).rejects.toBe(reason);
        expect(loadSignal).not.toBe(controller.signal);
        expect(loadSignal?.aborted).toBe(false);

        scan.resolve({ items: [], nextCursor: undefined, hasMore: false });
        await expect(follower).resolves.toMatchObject({ sessions: [] });
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      } finally {
        scan.resolve({ items: [], nextCursor: undefined, hasMore: false });
        listSessionsSpy.mockRestore();
      }
    });

    it('aborts and detaches a catalog scan after its last waiter cancels', async () => {
      let firstLoadSignal: AbortSignal | undefined;
      let invocation = 0;
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockImplementation(async (options) => {
          invocation += 1;
          if (invocation > 1) {
            return { items: [], nextCursor: undefined, hasMore: false };
          }
          firstLoadSignal = options.signal;
          await new Promise<void>((_resolve, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => reject(options.signal?.reason),
              { once: true },
            );
          });
          return { items: [], nextCursor: undefined, hasMore: false };
        });
      const firstController = new AbortController();
      const secondController = new AbortController();
      const firstReason = new Error('first waiter disconnected');
      const secondReason = new Error('last waiter disconnected');
      const readOptions = {
        runtimeBaseDir: path.join(runtimeDir, 'cancel-all-waiters'),
      };

      try {
        const first = listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { view: 'organized' },
          { ...readOptions, signal: firstController.signal },
        );
        const second = listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { sourceType: 'default' },
          { ...readOptions, signal: secondController.signal },
        );
        await vi.waitFor(() => expect(firstLoadSignal).toBeDefined());

        firstController.abort(firstReason);
        await expect(first).rejects.toBe(firstReason);
        expect(firstLoadSignal?.aborted).toBe(false);
        secondController.abort(secondReason);
        await expect(second).rejects.toBe(secondReason);
        expect(firstLoadSignal?.aborted).toBe(true);

        await expect(
          listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            { view: 'organized' },
            readOptions,
          ),
        ).resolves.toMatchObject({ sessions: [] });
        expect(listSessionsSpy).toHaveBeenCalledTimes(2);
      } finally {
        listSessionsSpy.mockRestore();
      }
    });

    it('propagates catalog cancellation through worktree enrichment', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440016';
      const controller = new AbortController();
      const reason = new Error('cancelled during worktree enrichment');
      let sidecarSignal: AbortSignal | undefined;
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockResolvedValue({
          items: [
            {
              sessionId,
              cwd: WS_BOUND,
              startTime: '2026-05-17T12:00:00.000Z',
              mtime: Date.parse('2026-05-17T12:00:00.000Z'),
              prompt: 'persisted prompt',
              filePath: `/tmp/${sessionId}.jsonl`,
            },
          ],
          nextCursor: undefined,
          hasMore: false,
        });
      mockWt.readSidecar = async (_filePath: unknown, options: unknown) => {
        sidecarSignal = (options as { signal?: AbortSignal }).signal;
        await new Promise<void>((_resolve, reject) => {
          sidecarSignal?.addEventListener(
            'abort',
            () => reject(sidecarSignal?.reason),
            { once: true },
          );
        });
        return null;
      };

      try {
        const result = listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { view: 'organized' },
          {
            runtimeBaseDir: path.join(runtimeDir, 'cancel-sidecar'),
            signal: controller.signal,
          },
        );
        await vi.waitFor(() =>
          expect(sidecarSignal).toBeInstanceOf(AbortSignal),
        );
        expect(sidecarSignal).not.toBe(controller.signal);

        controller.abort(reason);

        await expect(result).rejects.toBe(reason);
        expect(sidecarSignal?.aborted).toBe(true);
      } finally {
        listSessionsSpy.mockRestore();
        mockWt.readSidecar = undefined;
      }
    });

    it('propagates cancellation through numeric pagination', async () => {
      const controller = new AbortController();
      const reason = new Error('numeric request disconnected');
      let scanSignal: AbortSignal | undefined;
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockImplementation(async (options) => {
          scanSignal = options.signal;
          controller.abort(reason);
          options.signal?.throwIfAborted();
          return { items: [], nextCursor: undefined, hasMore: false };
        });

      try {
        await expect(
          listWorkspaceSessionsForResponse(fakeBridge(), WS_BOUND, undefined, {
            runtimeBaseDir: runtimeDir,
            signal: controller.signal,
          }),
        ).rejects.toBe(reason);
        expect(scanSignal?.aborted).toBe(true);
      } finally {
        listSessionsSpy.mockRestore();
      }
    });

    it('does not start an organized catalog lookup after organization loading is cancelled', async () => {
      const controller = new AbortController();
      const reason = new Error('cancelled after organization read');
      const readSnapshotSpy = vi
        .spyOn(qwenCore.SessionOrganizationService.prototype, 'readSnapshot')
        .mockImplementation(async () => {
          controller.abort(reason);
          return { groups: [], sessions: new Map() };
        });
      const listSessionsSpy = vi.spyOn(
        SessionService.prototype,
        'listSessions',
      );

      try {
        await expect(
          listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            { view: 'organized' },
            {
              runtimeBaseDir: path.join(runtimeDir, 'cancel-organization'),
              signal: controller.signal,
            },
          ),
        ).rejects.toBe(reason);
        expect(listSessionsSpy).not.toHaveBeenCalled();
      } finally {
        readSnapshotSpy.mockRestore();
        listSessionsSpy.mockRestore();
      }
    });

    it('aborts a REST catalog scan when its last request disconnects', async () => {
      const workspaceCwd = path.join(WS_BOUND, 'rest-cancel-last-waiter');
      let loadSignal: AbortSignal | undefined;
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockImplementation(async (options) => {
          loadSignal = options.signal;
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
        { ...baseOpts, workspace: workspaceCwd },
        undefined,
        { bridge: fakeBridge(), boundWorkspace: workspaceCwd },
      );
      const catalogRequest = request(app)
        .get(
          `/workspace/${encodeURIComponent(workspaceCwd)}/sessions?view=organized`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      catalogRequest.end(() => undefined);

      try {
        await vi.waitFor(() => expect(loadSignal).toBeDefined());
        catalogRequest.abort();
        await vi.waitFor(() => expect(loadSignal?.aborted).toBe(true));
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      } finally {
        listSessionsSpy.mockRestore();
      }
    });

    it('keeps a shared REST catalog scan alive until every request disconnects', async () => {
      const workspaceCwd = path.join(WS_BOUND, 'rest-cancel-waiter');
      const scan = deferred<{
        items: SessionListItem[];
        nextCursor: undefined;
        hasMore: false;
      }>();
      let loadSignal: AbortSignal | undefined;
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockImplementation(async (options) => {
          loadSignal = options.signal;
          return scan.promise;
        });
      const app = createServeApp(
        { ...baseOpts, workspace: workspaceCwd },
        undefined,
        { bridge: fakeBridge(), boundWorkspace: workspaceCwd },
      );
      const url = `/workspace/${encodeURIComponent(workspaceCwd)}/sessions?view=organized`;
      const firstRequest = request(app)
        .get(url)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      firstRequest.end(() => undefined);
      const secondRequest = request(app)
        .get(url)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      secondRequest.end(() => undefined);

      try {
        await vi.waitFor(() => expect(loadSignal).toBeDefined());
        firstRequest.abort();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(loadSignal?.aborted).toBe(false);

        secondRequest.abort();
        await vi.waitFor(() => expect(loadSignal?.aborted).toBe(true));
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      } finally {
        scan.resolve({ items: [], nextCursor: undefined, hasMore: false });
        listSessionsSpy.mockRestore();
      }
    });

    it('reconciles a warm catalog on metadata update while keeping persistence asynchronous', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440015';
      const createdAt = '2026-05-17T12:00:00.000Z';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: createdAt,
        prompt: 'persisted title',
        mtime: new Date(createdAt),
      });
      let liveTitle = 'persisted title';
      const liveSummary = (): BridgeSessionSummary => ({
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt,
        displayName: liveTitle,
        clientCount: 1,
        hasActivePrompt: false,
      });
      const bridge = fakeBridge({
        listImpl: () => [liveSummary()],
        summaryImpl: () => liveSummary(),
        updateMetadataImpl: (_id, metadata) => {
          liveTitle = metadata.displayName ?? liveTitle;
          return { displayName: liveTitle };
        },
      });
      const listSessionsSpy = vi.spyOn(
        SessionService.prototype,
        'listSessions',
      );
      const readCatalogItemSpy = vi.spyOn(
        SessionService.prototype,
        'readCatalogSessionItem',
      );
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND, token: 'secret' },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const list = () =>
        request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret');

      try {
        expect((await list()).body.sessions).toEqual([
          expect.objectContaining({
            sessionId,
            displayName: 'persisted title',
          }),
        ]);
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);

        const updated = await request(app)
          .patch(`/session/${sessionId}/metadata`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ displayName: 'live title' });
        expect(updated.status).toBe(200);

        const persistedOnly = await listWorkspaceSessionsForResponse(
          bridge,
          WS_BOUND,
          { view: 'organized' },
          { mergeLive: false, runtimeBaseDir: runtimeDir },
        );
        expect(persistedOnly.sessions[0]?.displayName).toBe('persisted title');
        // Both watched and stat-based catalogs reconcile the dirty session.
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
        expect(readCatalogItemSpy).toHaveBeenCalledWith(
          sessionId,
          'active',
          expect.anything(),
        );

        expect((await list()).body.sessions).toEqual([
          expect.objectContaining({ sessionId, displayName: 'live title' }),
        ]);
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      } finally {
        listSessionsSpy.mockRestore();
        readCatalogItemSpy.mockRestore();
      }
    });

    it('loads every catalog page once for five concurrent query variants', async () => {
      const makeItem = (sessionId: string, minute: number): SessionListItem => {
        const timestamp = new Date(
          Date.UTC(2026, 4, 17, 12, minute),
        ).toISOString();
        return {
          sessionId,
          cwd: WS_BOUND,
          startTime: timestamp,
          mtime: Date.parse(timestamp),
          prompt: sessionId,
          filePath: `/tmp/${sessionId}.jsonl`,
        };
      };
      const first = makeItem('catalog-page-1', 0);
      const second = makeItem('catalog-page-2', 1);
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockImplementation(async (options) =>
          options.cursor === undefined
            ? { items: [first], nextCursor: 1, hasMore: true }
            : { items: [second], nextCursor: undefined, hasMore: false },
        );
      // Organized queries read their snapshot first. Keep sidecars in flight
      // until all five queries have reached the live merge, even without a watcher.
      const sidecar = deferred<null>();
      const readSidecar = vi.fn(() => sidecar.promise);
      mockWt.readSidecar = readSidecar;

      try {
        const bridge = fakeBridge();
        let observed = 0;
        const readOptions = {
          runtimeBaseDir: runtimeDir,
          onLiveSessionsObserved: () => {
            if (++observed === 5) sidecar.resolve(null);
          },
        };
        const results = await Promise.all([
          listWorkspaceSessionsForResponse(
            bridge,
            WS_BOUND,
            { view: 'organized', group: 'all' },
            readOptions,
          ),
          listWorkspaceSessionsForResponse(
            bridge,
            WS_BOUND,
            { view: 'organized', group: 'pinned' },
            readOptions,
          ),
          listWorkspaceSessionsForResponse(
            bridge,
            WS_BOUND,
            { sourceType: 'default' },
            readOptions,
          ),
          listWorkspaceSessionsForResponse(
            bridge,
            WS_BOUND,
            { parentSessionId: 'missing-parent' },
            readOptions,
          ),
          listWorkspaceSessionsForResponse(
            bridge,
            WS_BOUND,
            { view: 'organized', group: 'all', size: 1 },
            readOptions,
          ),
        ]);

        expect(results[0]?.sessions).toHaveLength(2);
        expect(results[1]?.sessions).toHaveLength(0);
        expect(results[2]?.sessions).toHaveLength(2);
        expect(results[3]?.sessions).toHaveLength(0);
        expect(results[4]?.sessions).toHaveLength(1);
        expect(listSessionsSpy).toHaveBeenCalledTimes(2);
        expect(readSidecar).toHaveBeenCalledTimes(2);
      } finally {
        sidecar.resolve(null);
        listSessionsSpy.mockRestore();
        mockWt.readSidecar = undefined;
      }
    });

    it('isolates cached catalogs by runtime root for the same workspace', async () => {
      const otherRuntimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-sessions-secondary-'),
      );
      const primaryId = '550e8400-e29b-41d4-a716-446655440011';
      const secondaryId = '550e8400-e29b-41d4-a716-446655440012';
      try {
        await writeStoredSession({
          sessionId: primaryId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:00:00.000Z',
          prompt: 'primary',
          mtime: new Date('2026-05-17T12:00:00.000Z'),
          runtimeBaseDir: runtimeDir,
        });
        await writeStoredSession({
          sessionId: secondaryId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:01:00.000Z',
          prompt: 'secondary',
          mtime: new Date('2026-05-17T12:01:00.000Z'),
          runtimeBaseDir: otherRuntimeDir,
        });

        const [primary, secondary] = await Promise.all([
          listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            { view: 'organized' },
            { runtimeBaseDir: runtimeDir },
          ),
          listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            { view: 'organized' },
            { runtimeBaseDir: otherRuntimeDir },
          ),
        ]);
        expect(primary.sessions.map((session) => session.sessionId)).toEqual([
          primaryId,
        ]);
        expect(secondary.sessions.map((session) => session.sessionId)).toEqual([
          secondaryId,
        ]);
      } finally {
        await fsp.rm(otherRuntimeDir, { recursive: true, force: true });
      }
    });

    it('records leader and waiter cache status before a persisted catalog scan fails', async () => {
      const error = new Error('catalog failed');
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockRejectedValueOnce(error)
        .mockResolvedValue({
          items: [],
          nextCursor: undefined,
          hasMore: false,
        });
      const setAttribute = vi.fn();
      const getSpanSpy = vi.spyOn(trace, 'getSpan').mockReturnValue({
        setAttribute,
      } as unknown as Span);
      try {
        const requests = [
          listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            { sourceType: 'default' },
            { runtimeBaseDir: runtimeDir },
          ),
          listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            { parentSessionId: 'missing-parent' },
            { runtimeBaseDir: runtimeDir },
          ),
        ];
        expect(await Promise.allSettled(requests)).toEqual([
          { status: 'rejected', reason: error },
          { status: 'rejected', reason: error },
        ]);
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.cache_status',
          'scan',
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.cache_status',
          'single_flight',
        );

        await Promise.all([
          listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            { sourceType: 'default' },
            { runtimeBaseDir: runtimeDir },
          ),
          listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            { parentSessionId: 'missing-parent' },
            { runtimeBaseDir: runtimeDir },
          ),
        ]);
        await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { sourceType: 'default' },
          { runtimeBaseDir: runtimeDir },
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.cache_status',
          'cache_hit',
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.cache_age_ms',
          expect.any(Number),
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.archive_state',
          'active',
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.query_kind',
          'metadata',
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.persisted_sessions',
          0,
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.scan_pages',
          1,
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.truncated',
          false,
        );
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.daemon.session_list.scan_duration_ms',
          expect.any(Number),
        );
        expect(
          setAttribute.mock.calls.filter(
            ([name]) =>
              name === 'qwen-code.daemon.session_list.scan_duration_ms',
          ),
        ).toHaveLength(2);
      } finally {
        getSpanSpy.mockRestore();
        listSessionsSpy.mockRestore();
      }
    });

    it('refreshes after TTL when a file changes after the scan already read it', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440014';
      const timestamp = '2026-05-17T12:00:00.000Z';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp,
        prompt: 'before concurrent write',
        mtime: new Date(timestamp),
      });
      let markSidecarStarted!: () => void;
      let releaseSidecar!: () => void;
      const sidecarStarted = new Promise<void>((resolve) => {
        markSidecarStarted = resolve;
      });
      const sidecarReleased = new Promise<void>((resolve) => {
        releaseSidecar = resolve;
      });
      let sidecarSlug = 'before-sidecar-write';
      mockWt.readSidecar = async () => {
        const scannedSlug = sidecarSlug;
        markSidecarStarted();
        await sidecarReleased;
        return {
          slug: scannedSlug,
          worktreePath: `${WS_BOUND}/.qwen/worktrees/${scannedSlug}`,
          worktreeBranch: `worktree-${scannedSlug}`,
          originalCwd: WS_BOUND,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
        };
      };
      mockWt.readMarkerLenient = async () => sessionId;

      try {
        const options = { view: 'organized' as const };
        const readOptions = { runtimeBaseDir: runtimeDir };
        const coldPromise = listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          options,
          readOptions,
        );
        await sidecarStarted;
        await writeStoredSession({
          sessionId,
          cwd: WS_BOUND,
          timestamp,
          prompt: 'after concurrent write',
          mtime: new Date('2026-05-17T12:01:00.000Z'),
        });
        sidecarSlug = 'after-sidecar-write';
        releaseSidecar();

        expect((await coldPromise).sessions[0]).toMatchObject({
          displayName: 'before concurrent write',
          worktree: { slug: 'before-sidecar-write' },
        });

        // Watched directory invalidation may reflect the external transcript
        // overwrite immediately; when directory watching is silent, the short
        // revalidation window guarantees refresh by 2,050ms.
        await new Promise((resolve) => setTimeout(resolve, 2_050));
        expect(
          (
            await listWorkspaceSessionsForResponse(
              fakeBridge(),
              WS_BOUND,
              options,
              readOptions,
            )
          ).sessions[0],
        ).toMatchObject({
          displayName: 'after concurrent write',
          worktree: { slug: 'after-sidecar-write' },
        });
      } finally {
        releaseSidecar();
        mockWt.readSidecar = undefined;
        mockWt.readMarker = undefined;
        mockWt.readMarkerLenient = undefined;
      }
    });

    it('invalidates the active catalog when a live session closes', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440013';
      const createdAt = '2026-05-17T12:00:00.000Z';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: createdAt,
        prompt: 'before close',
        mtime: new Date(createdAt),
      });
      let live = true;
      const liveSummary: BridgeSessionSummary = {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt,
        displayName: 'before close',
        clientCount: 1,
        hasActivePrompt: false,
      };
      const bridge = fakeBridge({
        listImpl: () => (live ? [liveSummary] : []),
        summaryImpl: (id) => {
          if (live && id === sessionId) return liveSummary;
          throw new SessionNotFoundError(id);
        },
        closeImpl: async () => {
          await writeStoredSession({
            sessionId,
            cwd: WS_BOUND,
            timestamp: createdAt,
            prompt: 'after close',
            mtime: new Date('2026-05-17T12:01:00.000Z'),
          });
          live = false;
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const list = () =>
        request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect((await list()).body.sessions).toEqual([
        expect.objectContaining({ sessionId, displayName: 'before close' }),
      ]);
      const closed = await request(app)
        .delete(`/session/${sessionId}`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(closed.status).toBe(204);
      expect((await list()).body.sessions).toEqual([
        expect.objectContaining({ sessionId, displayName: 'after close' }),
      ]);
    });

    it('updates and deletes session groups through REST', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored session',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const host = (req: request.Test): request.Test =>
        req.set('Host', `127.0.0.1:${baseOpts.port}`);

      const groupRes = await host(
        request(app).post(
          `/workspace/${encodeURIComponent(WS_BOUND)}/session-groups`,
        ),
      ).send({ name: 'Frontend', color: '#12ABEF' });
      expect(groupRes.status).toBe(201);
      expect(groupRes.body.group.color).toBe('#12abef');
      const groupId = groupRes.body.group.id as string;

      const updateRes = await host(
        request(app).patch(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/session-groups/${encodeURIComponent(groupId)}`,
        ),
      ).send({ name: 'UI', color: '#FEDCBA', order: 4 });
      expect(updateRes.status).toBe(200);
      expect(updateRes.body.group).toMatchObject({
        id: groupId,
        name: 'UI',
        color: '#fedcba',
        order: 4,
      });

      const organizationRes = await host(
        request(app).patch(`/session/${sessionId}/organization`),
      ).send({ isPinned: true, groupId });
      expect(organizationRes.status).toBe(200);

      const deleteRes = await host(
        request(app).delete(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/session-groups/${encodeURIComponent(groupId)}`,
        ),
      );
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body).toEqual({ deleted: true });

      const groupsRes = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/session-groups`,
        ),
      );
      expect(groupsRes.status).toBe(200);
      expect(groupsRes.body.groups).toEqual([]);

      const organized = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=ungrouped`,
        ),
      );
      expect(organized.status).toBe(200);
      expect(organized.body.sessions).toEqual([
        expect.objectContaining({
          sessionId,
          groupId: null,
          isPinned: true,
        }),
      ]);
    });

    it('rejects singular session-group mutations when the selected runtime is unavailable', async () => {
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: fakeBridge(),
      });
      const workspaceRegistry = createWorkspaceRegistry([runtime]);
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry,
      });
      workspaceRegistry.beginReplacement(
        workspaceRegistry.primaryEntry,
        'policy-2',
      );
      workspaceRegistry.blockReplacement(
        workspaceRegistry.primaryEntry,
        'runtime build failed',
      );

      const responses = await Promise.all([
        request(app)
          .post(`/workspace/${encodeURIComponent(WS_BOUND)}/session-groups`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ name: 'Frontend', color: 'blue' }),
        request(app)
          .patch(
            `/workspace/${encodeURIComponent(
              WS_BOUND,
            )}/session-groups/missing-group`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ name: 'Frontend' }),
        request(app)
          .delete(
            `/workspace/${encodeURIComponent(
              WS_BOUND,
            )}/session-groups/missing-group`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`),
      ]);

      for (const response of responses) {
        expect(response.status).toBe(503);
        expect(response.headers['retry-after']).toBe('1');
        expect(response.body.code).toBe('workspace_runtime_unavailable');
      }
    });

    it('rejects invalid session sorts before starting a workspace listing', async () => {
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge(), boundWorkspace: WS_BOUND },
      );
      const list = (query: string) =>
        request(app)
          .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions?${query}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
      const resolveListing = vi.spyOn(
        sessionListEtag,
        'resolveUsePersistedForSessionList',
      );
      try {
        for (const query of [
          'sortBy=bogus',
          'sortBy=updatedAt&sortBy=createdAt',
          'sortBy=archivedAt',
          'sortBy=archivedAt&archiveState=active',
        ]) {
          const res = await list(query).expect(400);
          expect(res.body.code).toBe('invalid_session_sort');
          expect(resolveListing).not.toHaveBeenCalled();
        }

        await list('sortBy=lastUserPromptAt').expect(200);
        await list('sortBy=archivedAt&archiveState=archived').expect(200);
        expect(
          resolveListing.mock.calls.map(([call]) => call.options),
        ).toMatchObject([
          { sortBy: 'lastUserPromptAt' },
          { sortBy: 'archivedAt', archiveState: 'archived' },
        ]);
      } finally {
        resolveListing.mockRestore();
      }
    });

    it('returns session organization errors for invalid REST inputs', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored session',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const host = (req: request.Test): request.Test =>
        req.set('Host', `127.0.0.1:${baseOpts.port}`);

      const invalidView = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=recent`,
        ),
      );
      expect(invalidView.status).toBe(400);
      expect(invalidView.body.code).toBe('invalid_session_view');

      const groupWithoutOrganizedView = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?group=pinned`,
        ),
      );
      expect(groupWithoutOrganizedView.status).toBe(400);
      expect(groupWithoutOrganizedView.body.code).toBe(
        'invalid_session_group_filter',
      );

      const groupRes = await host(
        request(app).post(
          `/workspace/${encodeURIComponent(WS_BOUND)}/session-groups`,
        ),
      ).send({ name: 'Backend', color: 'blue' });
      expect(groupRes.status).toBe(201);

      const duplicateGroup = await host(
        request(app).post(
          `/workspace/${encodeURIComponent(WS_BOUND)}/session-groups`,
        ),
      ).send({ name: 'backend', color: 'green' });
      expect(duplicateGroup.status).toBe(409);
      expect(duplicateGroup.body.code).toBe('group_name_conflict');

      const invalidOrganizationBody = await host(
        request(app).patch(`/session/${sessionId}/organization`),
      ).send({ isPinned: 'yes' });
      expect(invalidOrganizationBody.status).toBe(400);
      expect(invalidOrganizationBody.body.code).toBe(
        'invalid_session_organization',
      );

      const invalidColorBody = await host(
        request(app).patch(`/session/${sessionId}/organization`),
      ).send({ color: '#12abef' });
      expect(invalidColorBody.status).toBe(400);
      expect(invalidColorBody.body).toMatchObject({
        code: 'invalid_session_organization',
        field: 'color',
      });

      const unknownGroupFilter = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=missing-group`,
        ),
      );
      expect(unknownGroupFilter.status).toBe(404);
      expect(unknownGroupFilter.body.code).toBe('group_not_found');

      const unknownGroupAssignment = await host(
        request(app).patch(`/session/${sessionId}/organization`),
      ).send({ groupId: 'missing-group' });
      expect(unknownGroupAssignment.status).toBe(404);
      expect(unknownGroupAssignment.body.code).toBe('group_not_found');

      const missingSession = await host(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440099/organization',
        ),
      ).send({ isPinned: true });
      expect(missingSession.status).toBe(404);
    });

    it('assigns a quick color tag through REST and surfaces it in organized lists', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      await writeStoredSession({
        sessionId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored session',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const host = (req: request.Test): request.Test =>
        req.set('Host', `127.0.0.1:${baseOpts.port}`);

      const assignRes = await host(
        request(app).patch(`/session/${sessionId}/organization`),
      ).send({ color: 'green' });
      expect(assignRes.status).toBe(200);
      expect(assignRes.body).toMatchObject({
        sessionId,
        color: 'green',
        groupId: null,
      });

      const organized = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=all`,
        ),
      );
      expect(organized.status).toBe(200);
      expect(organized.body.sessions).toEqual([
        expect.objectContaining({ sessionId, color: 'green', groupId: null }),
      ]);

      // Picking "Ungrouped" (or a named group) clears the color tag.
      const clearRes = await host(
        request(app).patch(`/session/${sessionId}/organization`),
      ).send({ color: null });
      expect(clearRes.status).toBe(200);
      expect(clearRes.body.color).toBeNull();
    });
  });
});
