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
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { listWorkspaceSessionsForResponse } from './server.js';
import {
  invalidateWorkspaceSessionListCache,
  MAX_SESSION_PAGE_SIZE,
} from './server/session-list.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { upsertSessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import {
  useSessionRuntime,
  runtimeDir,
  writeStoredSession,
  writeStoredSessions,
} from './__tests__/server-session-fixture.js';

describe('createServeApp', () => {
  describe('GET /workspace/:id/sessions', () => {
    useSessionRuntime('qwen-serve-sessions-');

    it('does not repeat an organized row whose live watermark leads its mtime', async () => {
      // The page-1 cursor is encoded from merged activity keys. A later page
      // that keyed the same row by persisted mtime alone would place the row
      // behind the cursor boundary and return it a second time, displacing a
      // genuinely new row.
      const liveId = '550e8400-e29b-41d4-a716-446655450000';
      await writeStoredSession({
        sessionId: liveId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'live and persisted',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      for (let i = 0; i < 2; i++) {
        await writeStoredSession({
          sessionId: `550e8400-e29b-41d4-a716-44665545000${i + 1}`,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:00:00.000Z',
          prompt: `persisted ${i}`,
          mtime: new Date(`2026-05-17T12:0${i + 1}:00.000Z`),
        });
      }
      // The transcript flush is still queued, so the watermark leads the mtime.
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: liveId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T11:00:00.000Z',
            updatedAt: '2026-05-17T12:05:00.000Z',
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
      const host = (req: request.Test): request.Test =>
        req.set('Host', `127.0.0.1:${baseOpts.port}`);

      const page1 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&size=2`,
        ),
      );
      expect(page1.status).toBe(200);
      // The watermark sorts the live row to the top even though its mtime is
      // the oldest of the three.
      expect(
        page1.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual([liveId, '550e8400-e29b-41d4-a716-446655450002']);

      const page2 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/sessions?view=organized&size=2&cursor=${encodeURIComponent(
            page1.body.nextCursor as string,
          )}`,
        ),
      );
      expect(page2.status).toBe(200);
      const allIds = [...page1.body.sessions, ...page2.body.sessions].map(
        (session: { sessionId: string }) => session.sessionId,
      );
      expect(allIds).toEqual([
        liveId,
        '550e8400-e29b-41d4-a716-446655450002',
        '550e8400-e29b-41d4-a716-446655450001',
      ]);
      expect(new Set(allIds).size).toBe(3);
    });

    it('does not repeat an organized row whose live entry retires between pages', async () => {
      // The merged activity key regresses from the watermark to the persisted
      // mtime when the live entry disappears between page fetches. The cursor
      // carries the identities already emitted at a live-derived key, so the
      // regressed row must not be re-admitted by the strictly-older filter.
      const liveId = '550e8400-e29b-41d4-a716-446655460000';
      await writeStoredSession({
        sessionId: liveId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'retires mid-pass',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655460001',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'persisted 1',
        mtime: new Date('2026-05-17T12:04:00.000Z'),
      });
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655460002',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'persisted 2',
        mtime: new Date('2026-05-17T12:03:00.000Z'),
      });
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655460003',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'persisted 3',
        mtime: new Date('2026-05-17T12:02:00.000Z'),
      });
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655460004',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'persisted 4',
        mtime: new Date('2026-05-17T12:01:00.000Z'),
      });
      let liveEntries = [
        {
          sessionId: liveId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T11:00:00.000Z',
          updatedAt: '2026-05-17T12:05:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        },
      ];
      const bridge = fakeBridge({ listImpl: () => liveEntries });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const host = (req: request.Test): request.Test =>
        req.set('Host', `127.0.0.1:${baseOpts.port}`);

      const page1 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&size=2`,
        ),
      );
      expect(page1.status).toBe(200);
      expect(
        page1.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual([liveId, '550e8400-e29b-41d4-a716-446655460001']);

      // The live entry retires before the next fetch; the row's key falls
      // back to its mtime, which sorts behind the page-1 cursor boundary.
      // Three pages, so the identity must survive an intermediate cursor:
      // page 2 re-encodes a non-empty carried set instead of minting one.
      liveEntries = [];
      const page2 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/sessions?view=organized&size=2&cursor=${encodeURIComponent(
            page1.body.nextCursor as string,
          )}`,
        ),
      );
      expect(page2.status).toBe(200);
      expect(
        page2.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual([
        '550e8400-e29b-41d4-a716-446655460002',
        '550e8400-e29b-41d4-a716-446655460003',
      ]);
      expect(page2.body.nextCursor).toBeDefined();
      const page2Cursor = JSON.parse(
        Buffer.from(page2.body.nextCursor as string, 'base64url').toString(
          'utf8',
        ),
      ) as { emitted?: string[] };
      // The retired row's persisted floor still re-enters under the page-2
      // boundary; dropping it from the re-encoded cursor would let page 3
      // re-admit it.
      expect(page2Cursor.emitted).toContain(liveId);

      const page3 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/sessions?view=organized&size=2&cursor=${encodeURIComponent(
            page2.body.nextCursor as string,
          )}`,
        ),
      );
      expect(page3.status).toBe(200);
      expect(
        page3.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual(['550e8400-e29b-41d4-a716-446655460004']);
      expect(page3.body.nextCursor).toBeUndefined();
      const allRetireIds = [
        ...page1.body.sessions,
        ...page2.body.sessions,
        ...page3.body.sessions,
      ].map((session: { sessionId: string }) => session.sessionId);
      expect(new Set(allRetireIds).size).toBe(5);
    });

    it('does not repeat an organized live-only row that persists between pages', async () => {
      // A live-only row is emitted keyed by its watermark. When it closes and
      // its first flush lands with an mtime that still sorts after the page-1
      // boundary, the persisted scan would re-emit it without the carried
      // exclusion.
      const liveOnlyId = '550e8400-e29b-41d4-a716-446655470000';
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655470001',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'persisted 1',
        mtime: new Date('2026-05-17T12:04:00.000Z'),
      });
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655470002',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'persisted 2',
        mtime: new Date('2026-05-17T12:03:00.000Z'),
      });
      let liveEntries = [
        {
          sessionId: liveOnlyId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T11:59:00.000Z',
          updatedAt: '2026-05-17T12:05:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        },
      ];
      const bridge = fakeBridge({ listImpl: () => liveEntries });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const host = (req: request.Test): request.Test =>
        req.set('Host', `127.0.0.1:${baseOpts.port}`);

      const page1 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&size=2`,
        ),
      );
      expect(page1.status).toBe(200);
      expect(
        page1.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual([liveOnlyId, '550e8400-e29b-41d4-a716-446655470001']);

      liveEntries = [];
      await writeStoredSession({
        sessionId: liveOnlyId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:59:00.000Z',
        prompt: 'flushed after close',
        mtime: new Date('2026-05-17T12:03:30.000Z'),
      });
      // The TTL cache would otherwise keep serving the pre-flush scan for the
      // rest of this test; production reaches the same state once it expires.
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      // Prove the flushed row reached the persisted scan page 2 will read:
      // were the invalidation to silently no-op, page 2 would be served the
      // pre-flush snapshot and pass without exercising the carried exclusion.
      const probe = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&size=3`,
        ),
      );
      expect(probe.status).toBe(200);
      expect(
        probe.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toContain(liveOnlyId);
      const page2 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/sessions?view=organized&size=2&cursor=${encodeURIComponent(
            page1.body.nextCursor as string,
          )}`,
        ),
      );
      expect(page2.status).toBe(200);
      expect(
        page2.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual(['550e8400-e29b-41d4-a716-446655470002']);
      expect(page2.body.nextCursor).toBeUndefined();
    });

    it('retains a carried identity whose first flush has not reached the cached scan', async () => {
      // Page 1 emits a live-only row at its watermark; the row then retires
      // and its first flush lands on disk, but page 2 is served the pre-flush
      // TTL-cached snapshot, so the row is absent from the collection while
      // not live. The identity must survive that transient absence, or the
      // fresh page-3 scan would re-admit the row at its flushed mtime.
      const liveOnlyId = '550e8400-e29b-41d4-a716-4466554a0000';
      const persistedRows = [
        ['550e8400-e29b-41d4-a716-4466554a0001', '2026-05-17T12:04:00.000Z'],
        ['550e8400-e29b-41d4-a716-4466554a0002', '2026-05-17T12:03:00.000Z'],
        ['550e8400-e29b-41d4-a716-4466554a0003', '2026-05-17T12:02:00.000Z'],
        ['550e8400-e29b-41d4-a716-4466554a0004', '2026-05-17T12:01:30.000Z'],
      ] as const;
      for (const [sessionId, mtime] of persistedRows) {
        await writeStoredSession({
          sessionId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:00:00.000Z',
          prompt: 'persisted',
          mtime: new Date(mtime),
        });
      }
      let liveEntries = [
        {
          sessionId: liveOnlyId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T11:59:00.000Z',
          updatedAt: '2026-05-17T12:05:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        },
      ];
      const bridge = fakeBridge({ listImpl: () => liveEntries });

      const page1 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: 2,
      });
      expect(page1.sessions.map((row) => row.sessionId)).toEqual([
        liveOnlyId,
        persistedRows[0][0],
      ]);

      // Retire and flush WITHOUT invalidating: page 2 must read the stale
      // pre-flush snapshot, where the carried row is absent and not live.
      liveEntries = [];
      await writeStoredSession({
        sessionId: liveOnlyId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:59:00.000Z',
        prompt: 'flushed after close',
        mtime: new Date('2026-05-17T12:00:30.000Z'),
      });
      const page2 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: 2,
        cursor: page1.nextCursor!,
      });
      expect(page2.sessions.map((row) => row.sessionId)).toEqual([
        persistedRows[1][0],
        persistedRows[2][0],
      ]);
      expect(page2.nextCursor).toBeDefined();
      const page2Cursor = JSON.parse(
        Buffer.from(page2.nextCursor!, 'base64url').toString('utf8'),
      ) as { emitted?: string[] };
      expect(page2Cursor.emitted).toContain(liveOnlyId);

      // Page 3 reads a fresh scan that contains the flushed row behind the
      // pass boundary; the carried identity must keep it excluded.
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const probe = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: 6,
      });
      expect(probe.sessions.map((row) => row.sessionId)).toContain(liveOnlyId);
      const page3 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: 2,
        cursor: page2.nextCursor!,
      });
      expect(page3.sessions.map((row) => row.sessionId)).toEqual([
        persistedRows[3][0],
      ]);
      expect(page3.nextCursor).toBeUndefined();
    });

    it('retains a carried identity across a mid-pass live-list failure', async () => {
      // Page 1 emits a live-only row; the live list then becomes unavailable
      // for the rest of the pass while the row's first flush lands behind the
      // boundary. Liveness of the absent carried row cannot be ruled out, so
      // the identity is retained and the failed merge is surfaced.
      const liveOnlyId = '550e8400-e29b-41d4-a716-4466554c0000';
      const persistedRows = [
        ['550e8400-e29b-41d4-a716-4466554c0001', '2026-05-17T12:04:00.000Z'],
        ['550e8400-e29b-41d4-a716-4466554c0002', '2026-05-17T12:03:00.000Z'],
        ['550e8400-e29b-41d4-a716-4466554c0003', '2026-05-17T12:02:00.000Z'],
        ['550e8400-e29b-41d4-a716-4466554c0004', '2026-05-17T12:01:00.000Z'],
      ] as const;
      for (const [sessionId, mtime] of persistedRows) {
        await writeStoredSession({
          sessionId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:00:00.000Z',
          prompt: 'persisted',
          mtime: new Date(mtime),
        });
      }
      let liveListAvailable = true;
      const liveEntries = [
        {
          sessionId: liveOnlyId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T11:59:00.000Z',
          updatedAt: '2026-05-17T12:05:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        },
      ];
      const bridge = fakeBridge({
        listImpl: () => {
          if (!liveListAvailable) {
            throw new Error('bridge unavailable mid-pass');
          }
          return liveEntries;
        },
      });

      const page1 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: 2,
      });
      expect(page1.sessions.map((row) => row.sessionId)).toEqual([
        liveOnlyId,
        persistedRows[0][0],
      ]);

      liveListAvailable = false;
      const page2 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: 2,
        cursor: page1.nextCursor!,
      });
      expect(page2.liveMergeFailed).toBe(true);
      expect(page2.sessions.map((row) => row.sessionId)).toEqual([
        persistedRows[1][0],
        persistedRows[2][0],
      ]);
      expect(page2.nextCursor).toBeDefined();

      await writeStoredSession({
        sessionId: liveOnlyId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:59:00.000Z',
        prompt: 'flushed after failure',
        mtime: new Date('2026-05-17T12:00:30.000Z'),
      });
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const page3 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: 2,
        cursor: page2.nextCursor!,
      });
      expect(page3.liveMergeFailed).toBe(true);
      expect(page3.sessions.map((row) => row.sessionId)).toEqual([
        persistedRows[3][0],
      ]);
      expect(page3.nextCursor).toBeUndefined();
    });

    it('does not repeat an organized row unpinned between page fetches', async () => {
      // Page 1 emits a pinned live row whose persisted floor sits far behind
      // the unpinned boundary. `reenters` must hold the identity under both
      // pin states: an unpin between fetches re-keys the row into the
      // unpinned block behind the boundary, where the strictly-older filter
      // would re-admit it.
      const pinnedId = '550e8400-e29b-41d4-a716-4466554d0000';
      await writeStoredSession({
        sessionId: pinnedId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'pinned row',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      const unpinnedRows = [
        ['550e8400-e29b-41d4-a716-4466554d0001', '2026-05-17T12:04:00.000Z'],
        ['550e8400-e29b-41d4-a716-4466554d0002', '2026-05-17T12:03:00.000Z'],
        ['550e8400-e29b-41d4-a716-4466554d0003', '2026-05-17T12:02:00.000Z'],
      ] as const;
      for (const [sessionId, mtime] of unpinnedRows) {
        await writeStoredSession({
          sessionId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:00:00.000Z',
          prompt: 'unpinned row',
          mtime: new Date(mtime),
        });
      }
      let liveEntries = [
        {
          sessionId: pinnedId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T11:00:00.000Z',
          updatedAt: '2026-05-17T12:05:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        },
      ];
      const bridge = fakeBridge({ listImpl: () => liveEntries });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const host = (req: request.Test): request.Test =>
        req.set('Host', `127.0.0.1:${baseOpts.port}`);
      const pin = await host(
        request(app).patch(`/session/${pinnedId}/organization`),
      ).send({ isPinned: true });
      expect(pin.status).toBe(200);

      const page1 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&size=2`,
        ),
      );
      expect(page1.status).toBe(200);
      expect(
        page1.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual([pinnedId, unpinnedRows[0][0]]);

      // The row retires and the user unpins it between fetches, re-keying it
      // behind the unpinned page-1 boundary.
      liveEntries = [];
      const unpin = await host(
        request(app).patch(`/session/${pinnedId}/organization`),
      ).send({ isPinned: false });
      expect(unpin.status).toBe(200);

      const page2 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/sessions?view=organized&size=2&cursor=${encodeURIComponent(
            page1.body.nextCursor as string,
          )}`,
        ),
      );
      expect(page2.status).toBe(200);
      expect(
        page2.body.sessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual([unpinnedRows[1][0], unpinnedRows[2][0]]);
      expect(page2.body.nextCursor).toBeUndefined();
      const allIds = [...page1.body.sessions, ...page2.body.sessions].map(
        (session: { sessionId: string }) => session.sessionId,
      );
      expect(new Set(allIds).size).toBe(4);
    });

    it('caps the carried emitted identities and degrades the overflow to at-most-once duplicates', async () => {
      const rowId = (n: number) =>
        `550e8400-e29b-41d4-a716-44665548${String(n).padStart(4, '0')}`;
      const oldId = '550e8400-e29b-41d4-a716-446655499999';
      const total = 70;
      for (let i = 0; i < total; i++) {
        await writeStoredSession({
          sessionId: rowId(i),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:00:00.000Z',
          prompt: `watermarked ${i}`,
          mtime: new Date(Date.UTC(2026, 4, 17, 12, 1, i)),
        });
      }
      await writeStoredSession({
        sessionId: oldId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T10:00:00.000Z',
        prompt: 'old anchor',
        mtime: new Date(Date.UTC(2026, 4, 17, 11, 0, 0)),
      });
      let liveEntries = Array.from({ length: total }, (_, i) => ({
        sessionId: rowId(i),
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T11:00:00.000Z',
        updatedAt: new Date(Date.UTC(2026, 4, 17, 13, 0, i)).toISOString(),
        clientCount: 1,
        hasActivePrompt: false,
      }));
      const bridge = fakeBridge({ listImpl: () => liveEntries });

      const page1 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: total,
      });
      expect(page1.sessions).toHaveLength(total);
      expect(page1.nextCursor).toBeDefined();
      const decoded = JSON.parse(
        Buffer.from(page1.nextCursor!, 'base64url').toString('utf8'),
      ) as { emitted?: string[] };
      // 70 rows were emitted at watermark keys; the cursor keeps the 64 with
      // the lowest persisted floors and drops the 6 that leave the
      // re-admission window soonest.
      expect(decoded.emitted).toHaveLength(64);
      expect(decoded.emitted).toContain(rowId(0));
      expect(decoded.emitted).not.toContain(rowId(69));

      // Every watermark retires before page 2: the 64 carried identities stay
      // excluded, the 6 dropped ones degrade to an at-most-once duplicate,
      // and the anchor row still surfaces.
      liveEntries = [];
      const page2 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        size: total,
        cursor: page1.nextCursor!,
      });
      expect(page2.sessions.map((s) => s.sessionId)).toEqual([
        rowId(69),
        rowId(68),
        rowId(67),
        rowId(66),
        rowId(65),
        rowId(64),
        oldId,
      ]);
    });

    it('rejects an organized cursor whose emitted list is malformed', async () => {
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'only session',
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
      const forged = (emitted: unknown): string =>
        Buffer.from(
          JSON.stringify({
            group: 'all',
            archiveState: 'active',
            last: {
              isPinned: false,
              activityTime: Date.parse('2026-05-17T12:00:00.000Z'),
              sessionId: '550e8400-e29b-41d4-a716-446655440000',
            },
            emitted,
          }),
          'utf8',
        ).toString('base64url');
      for (const emitted of ['nope', [''], [42]]) {
        const res = await host(
          request(app).get(
            `/workspace/${encodeURIComponent(
              WS_BOUND,
            )}/sessions?view=organized&cursor=${encodeURIComponent(
              forged(emitted),
            )}`,
          ),
        );
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_cursor');
      }
    });

    it('paginates organized sessions with opaque cursors', async () => {
      for (let i = 0; i < 4; i++) {
        await writeStoredSession({
          sessionId: `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`,
          cwd: WS_BOUND,
          timestamp: `2026-05-17T12:0${i}:00.000Z`,
          prompt: `organized ${i}`,
          mtime: new Date(`2026-05-17T12:1${i}:00.000Z`),
        });
      }
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const host = (req: request.Test): request.Test =>
        req.set('Host', `127.0.0.1:${baseOpts.port}`);

      const page1 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&size=2`,
        ),
      );
      expect(page1.status).toBe(200);
      expect(page1.body.sessions).toHaveLength(2);
      expect(page1.body.nextCursor).toEqual(expect.any(String));

      const insertedSessionId = '550e8400-e29b-41d4-a716-446655449999';
      await writeStoredSession({
        sessionId: insertedSessionId,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:09:00.000Z',
        prompt: 'organized inserted',
        mtime: new Date('2026-05-17T12:19:00.000Z'),
      });

      const page2 = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/sessions?view=organized&size=2&cursor=${encodeURIComponent(
            page1.body.nextCursor as string,
          )}`,
        ),
      );
      expect(page2.status).toBe(200);
      expect(page2.body.sessions).toHaveLength(2);
      expect(page2.body.nextCursor).toBeUndefined();

      const allIds = [...page1.body.sessions, ...page2.body.sessions].map(
        (session: { sessionId: string }) => session.sessionId,
      );
      expect(new Set(allIds).size).toBe(4);
      expect(allIds).not.toContain(insertedSessionId);

      const mismatchedCursor = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/sessions?view=organized&group=pinned&cursor=${encodeURIComponent(
            page1.body.nextCursor as string,
          )}`,
        ),
      );
      expect(mismatchedCursor.status).toBe(400);
      expect(mismatchedCursor.body.code).toBe('invalid_cursor');
      expect(mismatchedCursor.body.error).toContain(
        'not a valid organized cursor',
      );

      const invalidCursor = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(
            WS_BOUND,
          )}/sessions?view=organized&cursor=not-a-cursor`,
        ),
      );
      expect(invalidCursor.status).toBe(400);
      expect(invalidCursor.body.code).toBe('invalid_cursor');
      expect(invalidCursor.body.error).toContain(
        'not a valid organized cursor',
      );
    });

    it('reports organized session truncation in the response', async () => {
      const items: SessionListItem[] = Array.from(
        { length: 50_001 },
        (_, i) => {
          const timestamp = new Date(
            Date.UTC(2026, 4, 17, 12, 0, i),
          ).toISOString();
          return {
            sessionId: `session-${i}`,
            cwd: WS_BOUND,
            startTime: timestamp,
            mtime: Date.parse(timestamp),
            prompt: `prompt ${i}`,
            filePath: `/tmp/session-${i}.jsonl`,
          };
        },
      );
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockResolvedValue({
          items,
          nextCursor: 1,
          hasMore: true,
        });
      // 50,001 rows would otherwise trigger 50,001 real readWorktreeSession
      // sidecar reads; this test only exercises the truncation contract.
      mockWt.readSidecar = () => Promise.resolve(null);

      try {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, boundWorkspace: WS_BOUND },
        );
        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.body.sessions).toHaveLength(20);
        expect(res.body.truncated).toBe(true);
      } finally {
        listSessionsSpy.mockRestore();
        mockWt.readSidecar = undefined;
      }
    });

    it('stops organized session scans when a cursor page is empty', async () => {
      const listSessionsSpy = vi
        .spyOn(SessionService.prototype, 'listSessions')
        .mockResolvedValue({
          items: [],
          nextCursor: 1,
          hasMore: true,
        });

      try {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, boundWorkspace: WS_BOUND },
        );
        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.body.sessions).toEqual([]);
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      } finally {
        listSessionsSpy.mockRestore();
      }
    });

    it('allows session organization mutations on loopback without a token', async () => {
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
      ).send({ name: 'Local', color: 'green' });
      expect(groupRes.status).toBe(201);

      const organizationRes = await host(
        request(app).patch(`/session/${sessionId}/organization`),
      ).send({ isPinned: true, groupId: groupRes.body.group.id });
      expect(organizationRes.status).toBe(200);

      const organized = await host(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=pinned`,
        ),
      );
      expect(organized.status).toBe(200);
      expect(organized.body.sessions).toEqual([
        expect.objectContaining({
          sessionId,
          isPinned: true,
          groupId: groupRes.body.group.id,
        }),
      ]);
    });

    it('applies organization metadata to live-only sessions in organized lists', async () => {
      const liveId = '550e8400-e29b-41d4-a716-446655440099';
      const liveSummary = {
        sessionId: liveId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        updatedAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      };
      const bridge = fakeBridge({
        listImpl: () => [liveSummary],
        summaryImpl: () => liveSummary,
      });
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

      const organizationRes = await auth(
        request(app).patch(`/session/${liveId}/organization`),
      ).send({ isPinned: true, groupId: groupRes.body.group.id });
      expect(organizationRes.status).toBe(200);

      const organized = await auth(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=all`,
        ),
      );
      expect(organized.status).toBe(200);
      expect(organized.body.sessions).toEqual([
        expect.objectContaining({
          sessionId: liveId,
          isPinned: true,
          groupId: groupRes.body.group.id,
        }),
      ]);

      const pinned = await auth(
        request(app).get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=pinned`,
        ),
      );
      expect(pinned.status).toBe(200);
      expect(pinned.body.sessions).toEqual([
        expect.objectContaining({
          sessionId: liveId,
          isPinned: true,
          groupId: groupRes.body.group.id,
        }),
      ]);
    });

    it('excludes live sessions from subsequent pages to prevent cross-page duplicates', async () => {
      const liveId = '550e8400-e29b-41d4-a716-446655440099';
      for (let i = 0; i < 5; i++) {
        const id =
          i === 2
            ? liveId
            : `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`;
        await writeStoredSession({
          sessionId: id,
          cwd: WS_BOUND,
          timestamp: `2026-05-17T12:0${i}:00.000Z`,
          prompt: `prompt ${i}`,
          mtime: new Date(`2026-05-17T12:1${i}:00.000Z`),
        });
      }
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: liveId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:02:00.000Z',
            updatedAt: '2026-05-17T12:50:00.000Z',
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

      const page1 = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=3`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(page1.status).toBe(200);
      const page1Ids = page1.body.sessions.map(
        (s: { sessionId: string }) => s.sessionId,
      );

      const page2 = await request(app)
        .get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=3&cursor=${page1.body.nextCursor}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(page2.status).toBe(200);
      const page2Ids = page2.body.sessions.map(
        (s: { sessionId: string }) => s.sessionId,
      );

      const allIds = [...page1Ids, ...page2Ids];
      const uniqueIds = new Set(allIds);
      expect(uniqueIds.size).toBe(allIds.length);
    });

    it('clamps size=0 to 1', async () => {
      const id = '550e8400-e29b-41d4-a716-446655440000';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'prompt',
        mtime: new Date('2026-05-17T12:10:00.000Z'),
      });
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=0`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(1);
    });

    it('ignores malformed size query values', async () => {
      await writeStoredSessions(3);
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      for (const malformedSize of ['1abc', '1.5', '1e2', '0x10']) {
        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=${malformedSize}`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.sessions).toHaveLength(3);
        expect(res.body.nextCursor).toBeUndefined();
      }
    });

    it('clamps unsafe finite HTTP size values to the max page size', async () => {
      await writeStoredSessions(21);
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(
          `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=9007199254740992`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(21);
      expect(res.body.nextCursor).toBeUndefined();
    });

    it('uses the default page size for invalid non-HTTP size values', async () => {
      for (const invalidSize of [
        1.5,
        Number.MAX_SAFE_INTEGER + 1,
        Number.POSITIVE_INFINITY,
      ]) {
        await fsp.rm(runtimeDir, { recursive: true, force: true });
        await fsp.mkdir(runtimeDir, { recursive: true });
        await writeStoredSessions(21);
        const result = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { size: invalidSize },
        );

        expect(result.sessions).toHaveLength(20);
        expect(result.nextCursor).toBeDefined();
      }
    });

    it('clamps HTTP size to MAX_SESSION_PAGE_SIZE', async () => {
      await writeStoredSessions(MAX_SESSION_PAGE_SIZE + 1);
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions?size=900`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(MAX_SESSION_PAGE_SIZE);
      expect(res.body.nextCursor).toEqual(expect.any(String));
    });

    it('400 workspace_mismatch when querying a cross-workspace path (#3803 §02)', async () => {
      // Pin the §02 cross-workspace rejection: querying any path
      // that doesn't canonicalize to the bound workspace gets a 400
      // with `code: 'workspace_mismatch'` and both paths in the
      // body — so an orchestrator-aware client can route to / spawn
      // the right daemon. The bridge MUST NOT be touched (a silent
      // fallback would defeat the whole purpose of §02).
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_DIFFERENT)}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('workspace_mismatch');
      expect(res.body.boundWorkspace).toBe(WS_BOUND);
      expect(res.body.requestedWorkspace).toBe(WS_DIFFERENT);
      expect(bridge.listCalls).toHaveLength(0);
    });

    it('400 when :id does not decode to an absolute path', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .get(`/workspace/${encodeURIComponent('relative/path')}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(400);
      expect(bridge.listCalls).toHaveLength(0);
    });

    describe('standalone conversation filter', () => {
      const standaloneId = (n: number) =>
        `650e8400-e29b-41d4-a716-44665544${String(n).padStart(4, '0')}`;

      it('filters explicit and legacy top-level rows before pagination', async () => {
        const rows = [
          { id: standaloneId(1), sourceType: 'standalone' },
          { id: standaloneId(2) },
          { id: standaloneId(3), sourceType: 'default' },
          {
            id: standaloneId(4),
            sourceType: 'default',
            sourceId: 'realtime_voice:call-1',
          },
          { id: standaloneId(5), sourceType: 'scheduled_task' },
          {
            id: standaloneId(6),
            sourceType: 'standalone',
            parentSessionId: standaloneId(1),
          },
        ];
        for (const [index, row] of rows.entries()) {
          const timestamp = new Date(
            Date.UTC(2026, 4, 17, 12, index, 0),
          ).toISOString();
          await writeStoredSession({
            sessionId: row.id,
            cwd: WS_BOUND,
            timestamp,
            prompt: `row ${index}`,
            mtime: new Date(timestamp),
            ...(row.sourceType ? { sourceType: row.sourceType } : {}),
            ...(row.sourceId ? { sourceId: row.sourceId } : {}),
            ...(row.parentSessionId
              ? { parentSessionId: row.parentSessionId }
              : {}),
          });
        }

        const page1 = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { conversationKind: 'standalone-top-level', size: 2 },
        );
        const page2 = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          {
            conversationKind: 'standalone-top-level',
            size: 2,
            cursor: page1.nextCursor,
          },
        );

        expect(page1.sessions).toHaveLength(2);
        expect(page2.nextCursor).toBeUndefined();
        expect(
          new Set(
            [...page1.sessions, ...page2.sessions].map(
              (session) => session.sessionId,
            ),
          ),
        ).toEqual(new Set([standaloneId(1), standaloneId(2), standaloneId(3)]));
      });

      it('excludes case-conflicting UUIDs before pagination and live merge', async () => {
        const ambiguousId = standaloneId(10);
        const uniqueId = standaloneId(11);
        const makeItem = (id: string, minute: number): SessionListItem => ({
          sessionId: id,
          cwd: WS_BOUND,
          startTime: new Date(Date.UTC(2026, 4, 17, 12, minute)).toISOString(),
          mtime: Date.UTC(2026, 4, 17, 12, minute),
          prompt: id,
          filePath: `/transcripts/${id}.jsonl`,
          sourceType: 'standalone',
        });
        const listSessionsSpy = vi
          .spyOn(SessionService.prototype, 'listSessions')
          .mockResolvedValue({
            items: [
              makeItem(ambiguousId.toUpperCase(), 2),
              makeItem(ambiguousId, 1),
              makeItem(uniqueId, 0),
            ],
            nextCursor: undefined,
            hasMore: false,
          });

        try {
          const result = await listWorkspaceSessionsForResponse(
            fakeBridge({
              listImpl: () => [
                {
                  sessionId: ambiguousId,
                  workspaceCwd: WS_BOUND,
                  createdAt: '2026-05-17T12:03:00.000Z',
                  sourceType: 'standalone',
                  clientCount: 1,
                  hasActivePrompt: false,
                },
              ],
            }),
            WS_BOUND,
            { conversationKind: 'standalone-top-level', size: 1 },
          );

          expect(result.sessions.map((session) => session.sessionId)).toEqual([
            uniqueId,
          ]);
          expect(result.nextCursor).toBeUndefined();
        } finally {
          listSessionsSpy.mockRestore();
        }
      });

      it('renders sidecar prs for a live-only standalone row under its canonical id', async () => {
        // A standalone session can enter the bridge under a non-canonical
        // id spelling while its PR sidecar is stored under the canonical
        // id; the live-only metadata row must be keyed canonically AND
        // read the sidecar under the canonical id.
        const canonicalId = standaloneId(12);
        const service = new SessionService(WS_BOUND);
        const sidecarPath = service.getPrSessionPathForArchiveState(
          canonicalId,
          'active',
        );
        await fsp.rm(sidecarPath, { force: true });
        await upsertSessionPr(sidecarPath, {
          number: 9729,
          url: 'https://github.com/o/r/pull/9729',
        });

        const result = await listWorkspaceSessionsForResponse(
          fakeBridge({
            listImpl: () => [
              {
                sessionId: canonicalId.toUpperCase(),
                workspaceCwd: WS_BOUND,
                createdAt: '2026-05-17T12:00:00.000Z',
                sourceType: 'standalone',
                clientCount: 1,
                hasActivePrompt: false,
              },
            ],
          }),
          WS_BOUND,
          { conversationKind: 'standalone-top-level', size: 10 },
        );

        const row = result.sessions.find(
          (session) => session.sessionId === canonicalId,
        );
        expect(row).toBeDefined();
        expect(row?.prs?.map((pr) => pr.number)).toEqual([9729]);
      });
    });
  });
});

describe('createServeApp parent-scoped session pagination', () => {
  describe('GET /workspace/:id/sessions', () => {
    useSessionRuntime('qwen-serve-sessions-');

    describe('parentSessionId filter', () => {
      const PARENT = '00000000-0000-4000-8000-0000000000aa';
      const OTHER_PARENT = '00000000-0000-4000-8000-0000000000bb';
      // Distinct session ids sharing the writeStoredSessions UUID shape.
      const childId = (n: number) =>
        `550e8400-e29b-41d4-a716-44665544${String(n).padStart(4, '0')}`;

      it('returns only the sessions spawned by the given parent', async () => {
        // Two children of PARENT, one child of OTHER_PARENT, one orphan.
        await writeStoredSession({
          sessionId: childId(1),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:00:00.000Z',
          prompt: 'child one',
          mtime: new Date('2026-05-17T12:00:00.000Z'),
          parentSessionId: PARENT,
        });
        await writeStoredSession({
          sessionId: childId(2),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:01:00.000Z',
          prompt: 'child two',
          mtime: new Date('2026-05-17T12:01:00.000Z'),
          parentSessionId: PARENT,
        });
        await writeStoredSession({
          sessionId: childId(3),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:02:00.000Z',
          prompt: 'other parent',
          mtime: new Date('2026-05-17T12:02:00.000Z'),
          parentSessionId: OTHER_PARENT,
        });
        await writeStoredSession({
          sessionId: childId(4),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:03:00.000Z',
          prompt: 'orphan',
          mtime: new Date('2026-05-17T12:03:00.000Z'),
        });

        const result = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { parentSessionId: PARENT },
        );

        expect(result.sessions.map((s) => s.sessionId).sort()).toEqual([
          childId(1),
          childId(2),
        ]);
        for (const session of result.sessions) {
          expect(session.parentSessionId).toBe(PARENT);
        }
        expect(result.nextCursor).toBeUndefined();
      });

      it('returns an empty list when no session has the parent', async () => {
        await writeStoredSession({
          sessionId: childId(1),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:00:00.000Z',
          prompt: 'orphan',
          mtime: new Date('2026-05-17T12:00:00.000Z'),
        });
        await writeStoredSession({
          sessionId: childId(2),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:01:00.000Z',
          prompt: 'other parent',
          mtime: new Date('2026-05-17T12:01:00.000Z'),
          parentSessionId: OTHER_PARENT,
        });

        const result = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { parentSessionId: PARENT },
        );

        expect(result.sessions).toEqual([]);
        expect(result.nextCursor).toBeUndefined();
      });

      it('paginates matches with an opaque cursor across pages', async () => {
        const matchCount = 5;
        const pageSize = 3;
        for (let i = 0; i < matchCount; i++) {
          const timestamp = new Date(
            Date.UTC(2026, 4, 17, 12, i, 0),
          ).toISOString();
          await writeStoredSession({
            sessionId: childId(i),
            cwd: WS_BOUND,
            timestamp,
            prompt: `child ${i}`,
            mtime: new Date(timestamp),
            parentSessionId: PARENT,
          });
        }
        // A non-matching session that must never appear on either page.
        await writeStoredSession({
          sessionId: childId(9),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T13:00:00.000Z',
          prompt: 'other parent',
          mtime: new Date('2026-05-17T13:00:00.000Z'),
          parentSessionId: OTHER_PARENT,
        });

        const page1 = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { parentSessionId: PARENT, size: pageSize },
        );
        expect(page1.sessions).toHaveLength(pageSize);
        expect(page1.nextCursor).toBeDefined();
        expect(page1.sessions.every((s) => s.parentSessionId === PARENT)).toBe(
          true,
        );

        const page2 = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          {
            parentSessionId: PARENT,
            size: pageSize,
            cursor: page1.nextCursor,
          },
        );
        expect(page2.sessions).toHaveLength(matchCount - pageSize);
        expect(page2.nextCursor).toBeUndefined();
        expect(page2.sessions.every((s) => s.parentSessionId === PARENT)).toBe(
          true,
        );

        const seen = [
          ...page1.sessions.map((s) => s.sessionId),
          ...page2.sessions.map((s) => s.sessionId),
        ];
        expect(new Set(seen).size).toBe(matchCount);
        const expected = new Set(
          Array.from({ length: matchCount }, (_, i) => childId(i)),
        );
        expect(new Set(seen)).toEqual(expected);
      });

      it('does not repeat a parent-filtered row whose live entry retires between pages', async () => {
        // The child's bridge watermark leads its transcript mtime. When the
        // live entry retires between fetches, the merged key regresses to the
        // mtime and the strictly-older cursor filter would re-admit the row
        // without the carried emitted-identity exclusion.
        const watermarked = childId(21);
        const older = childId(22);
        await writeStoredSession({
          sessionId: watermarked,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:59:00.000Z',
          prompt: 'watermarked child',
          mtime: new Date('2026-05-17T12:00:05.000Z'),
          parentSessionId: PARENT,
        });
        await writeStoredSession({
          sessionId: older,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:59:00.000Z',
          prompt: 'older child',
          mtime: new Date('2026-05-17T12:00:01.000Z'),
          parentSessionId: PARENT,
        });
        let liveEntries = [
          {
            sessionId: watermarked,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T11:59:00.000Z',
            updatedAt: '2026-05-17T12:00:09.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ];
        const bridge = fakeBridge({ listImpl: () => liveEntries });

        const page1 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
          parentSessionId: PARENT,
          size: 1,
        });
        expect(page1.sessions.map((row) => row.sessionId)).toEqual([
          watermarked,
        ]);
        expect(page1.nextCursor).toBeDefined();

        liveEntries = [];
        const page2 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
          parentSessionId: PARENT,
          size: 1,
          cursor: page1.nextCursor!,
        });
        expect(page2.sessions.map((row) => row.sessionId)).toEqual([older]);
        expect(page2.nextCursor).toBeUndefined();
      });

      it('does not repeat a parent-filtered live-only row that persists between pages', async () => {
        // The metadata path inserts live-only rows on every page, so once the
        // row closes and flushes, the persisted scan re-emits it keyed by an
        // mtime that can still sort after the page-1 boundary.
        const persistedChild = childId(31);
        const liveOnlyChild = childId(32);
        await writeStoredSession({
          sessionId: persistedChild,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:59:00.000Z',
          prompt: 'persisted child',
          mtime: new Date('2026-05-17T12:02:00.000Z'),
          parentSessionId: PARENT,
        });
        let liveEntries = [
          {
            sessionId: liveOnlyChild,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T11:59:00.000Z',
            updatedAt: '2026-05-17T12:05:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            parentSessionId: PARENT,
          },
        ];
        const bridge = fakeBridge({ listImpl: () => liveEntries });

        const page1 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
          parentSessionId: PARENT,
          size: 1,
        });
        expect(page1.sessions.map((row) => row.sessionId)).toEqual([
          liveOnlyChild,
        ]);
        expect(page1.nextCursor).toBeDefined();

        liveEntries = [];
        await writeStoredSession({
          sessionId: liveOnlyChild,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T11:59:00.000Z',
          prompt: 'flushed child',
          mtime: new Date('2026-05-17T12:03:00.000Z'),
          parentSessionId: PARENT,
        });
        // The TTL cache would otherwise keep serving the pre-flush scan for
        // the rest of this test; production reaches the same state once it
        // expires.
        invalidateWorkspaceSessionListCache({
          runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
          workspaceCwd: WS_BOUND,
          archiveStates: ['active'],
        });
        // Prove the flushed row reached the persisted scan page 2 will read;
        // a silently no-op invalidation would otherwise pass this test
        // without exercising the carried exclusion.
        const probe = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
          parentSessionId: PARENT,
          size: 5,
        });
        expect(probe.sessions.map((row) => row.sessionId)).toContain(
          liveOnlyChild,
        );
        const page2 = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
          parentSessionId: PARENT,
          size: 1,
          cursor: page1.nextCursor!,
        });
        expect(page2.sessions.map((row) => row.sessionId)).toEqual([
          persistedChild,
        ]);
        expect(page2.nextCursor).toBeUndefined();
      });

      // Seeds `count` children of `parent` and returns parent's first-page
      // nextCursor (page size 2, so >2 children guarantees a next page).
      async function firstPageCursorFor(
        parent: string,
        count = 3,
      ): Promise<string> {
        for (let i = 0; i < count; i++) {
          const timestamp = new Date(
            Date.UTC(2026, 4, 17, 12, i, 0),
          ).toISOString();
          await writeStoredSession({
            sessionId: childId(i),
            cwd: WS_BOUND,
            timestamp,
            prompt: `child ${i}`,
            mtime: new Date(timestamp),
            parentSessionId: parent,
          });
        }
        const page1 = await listWorkspaceSessionsForResponse(
          fakeBridge(),
          WS_BOUND,
          { parentSessionId: parent, size: 2 },
        );
        expect(page1.nextCursor).toBeDefined();
        return page1.nextCursor!;
      }

      it("rejects parent A's cursor replayed against parent B (cursor is parent-scoped)", async () => {
        const cursor = await firstPageCursorFor(PARENT);
        // The cursor is bound to parent A; replaying it against parent B would
        // otherwise silently skip every B session newer than A's key.
        await expect(
          listWorkspaceSessionsForResponse(fakeBridge(), WS_BOUND, {
            parentSessionId: OTHER_PARENT,
            size: 2,
            cursor,
          }),
        ).rejects.toThrow(/not a valid parent cursor/);
      });

      it('rejects a parent cursor reused across archiveState (active → archived)', async () => {
        const cursor = await firstPageCursorFor(PARENT);
        // Same parent, but the cursor was minted for the active set — the
        // archiveState is bound into it, so reusing it on the archived set is
        // rejected rather than skipping archived matches by an unrelated key.
        await expect(
          listWorkspaceSessionsForResponse(fakeBridge(), WS_BOUND, {
            parentSessionId: PARENT,
            archiveState: 'archived',
            size: 2,
            cursor,
          }),
        ).rejects.toThrow(/not a valid parent cursor/);
      });

      it("HTTP: 400 invalid_cursor when parent A's cursor is replayed against parent B", async () => {
        for (let i = 0; i < 3; i++) {
          const timestamp = new Date(
            Date.UTC(2026, 4, 17, 12, i, 0),
          ).toISOString();
          await writeStoredSession({
            sessionId: childId(i),
            cwd: WS_BOUND,
            timestamp,
            prompt: `child ${i}`,
            mtime: new Date(timestamp),
            parentSessionId: PARENT,
          });
        }
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, boundWorkspace: WS_BOUND },
        );
        const page1 = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?parentSessionId=${PARENT}&size=2`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(page1.status).toBe(200);
        expect(page1.body.nextCursor).toBeDefined();

        const reused = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?parentSessionId=${OTHER_PARENT}&size=2&cursor=${encodeURIComponent(
              page1.body.nextCursor as string,
            )}`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(reused.status).toBe(400);
        expect(reused.body.code).toBe('invalid_cursor');
      });

      it('HTTP: returns the filtered list for ?parentSessionId=P', async () => {
        await writeStoredSession({
          sessionId: childId(1),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:00:00.000Z',
          prompt: 'child one',
          mtime: new Date('2026-05-17T12:00:00.000Z'),
          parentSessionId: PARENT,
        });
        await writeStoredSession({
          sessionId: childId(2),
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:01:00.000Z',
          prompt: 'other parent',
          mtime: new Date('2026-05-17T12:01:00.000Z'),
          parentSessionId: OTHER_PARENT,
        });
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, boundWorkspace: WS_BOUND },
        );
        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?parentSessionId=${PARENT}`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.sessions).toHaveLength(1);
        expect(res.body.sessions[0].sessionId).toBe(childId(1));
        expect(res.body.sessions[0].parentSessionId).toBe(PARENT);
      });

      it('HTTP: 400 invalid_parent_session_filter with view=organized', async () => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, boundWorkspace: WS_BOUND },
        );
        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?parentSessionId=${PARENT}&view=organized`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_parent_session_filter');
      });

      it('HTTP: 400 invalid_parent_session_id for an empty parentSessionId', async () => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, boundWorkspace: WS_BOUND },
        );
        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?parentSessionId=`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_parent_session_id');
      });
    });

    describe('session source filter', () => {
      it('includes an active Qwen Live task before transcript persistence', async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440210';
        const bridge = fakeBridge({
          listImpl: () => [
            {
              sessionId,
              workspaceCwd: WS_BOUND,
              createdAt: '2026-05-17T12:00:00.000Z',
              sourceType: 'qwen-live',
              clientCount: 1,
              hasActivePrompt: true,
            },
          ],
        });
        const result = await listWorkspaceSessionsForResponse(
          bridge,
          WS_BOUND,
          {
            sourceType: 'default',
            view: 'organized',
            group: 'all',
          },
        );
        expect(result.sessions).toEqual([
          expect.objectContaining({
            sessionId,
            sourceType: 'qwen-live',
            hasActivePrompt: true,
          }),
        ]);
      });

      it.each([undefined, 'organized'] as const)(
        'lists persisted Qwen Live tasks in the default catalog (%s)',
        async (view) => {
          const sessionId = '550e8400-e29b-41d4-a716-446655440209';
          await writeStoredSession({
            sessionId,
            cwd: WS_BOUND,
            timestamp: '2026-05-17T12:00:00.000Z',
            prompt: 'voice delegated task',
            mtime: new Date('2026-05-17T12:00:00.000Z'),
            sourceType: 'qwen-live',
            sourceId: 'voice-1',
          });
          for (const sourceType of ['default', 'qwen-live', 'channel']) {
            const result = await listWorkspaceSessionsForResponse(
              fakeBridge(),
              WS_BOUND,
              {
                sourceType,
                ...(view ? { view, group: 'all' } : {}),
              },
            );
            expect(
              result.sessions.filter((row) => row.sessionId === sessionId),
            ).toEqual(
              sourceType === 'channel'
                ? []
                : [
                    expect.objectContaining({
                      sessionId,
                      sourceType: 'qwen-live',
                      sourceId: 'voice-1',
                    }),
                  ],
            );
          }
          const mismatch = await listWorkspaceSessionsForResponse(
            fakeBridge(),
            WS_BOUND,
            {
              sourceType: 'default',
              sourceId: 'other',
              ...(view ? { view, group: 'all' } : {}),
            },
          );
          expect(mismatch.sessions).toEqual([]);
        },
      );

      it.each(['sub_session', 'workspace_send'])(
        'lists %s workspace sub-sessions in the default catalog',
        async (sourceType) => {
          const sessionId = '550e8400-e29b-41d4-a716-446655440299';
          await writeStoredSession({
            sessionId,
            cwd: WS_BOUND,
            timestamp: '2026-05-17T12:00:00.000Z',
            prompt: 'workspace sub-session',
            mtime: new Date('2026-05-17T12:00:00.000Z'),
            sourceType,
          });
          for (const filter of ['default', sourceType, 'channel']) {
            const result = await listWorkspaceSessionsForResponse(
              fakeBridge(),
              WS_BOUND,
              { sourceType: filter },
            );
            expect(
              result.sessions.filter((row) => row.sessionId === sessionId),
            ).toEqual(
              filter === 'channel'
                ? []
                : [expect.objectContaining({ sessionId, sourceType })],
            );
          }
        },
      );

      it('includes legacy sessions in the default source filter', async () => {
        const legacyId = '550e8400-e29b-41d4-a716-446655440201';
        const defaultId = '550e8400-e29b-41d4-a716-446655440202';
        const scheduledId = '550e8400-e29b-41d4-a716-446655440203';
        await writeStoredSession({
          sessionId: legacyId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:00:00.000Z',
          prompt: 'legacy web shell session',
          mtime: new Date('2026-05-17T12:00:00.000Z'),
        });
        await writeStoredSession({
          sessionId: defaultId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:01:00.000Z',
          prompt: 'default web shell session',
          mtime: new Date('2026-05-17T12:01:00.000Z'),
          sourceType: 'default',
          sourceId: 'web-1',
        });
        await writeStoredSession({
          sessionId: scheduledId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:02:00.000Z',
          prompt: 'scheduled session',
          mtime: new Date('2026-05-17T12:02:00.000Z'),
          sourceType: 'scheduled_task',
          sourceId: 'task-1',
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge(), boundWorkspace: WS_BOUND },
        );
        const get = (query: string) =>
          request(app)
            .get(`/workspace/${encodeURIComponent(WS_BOUND)}/sessions?${query}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`);

        const defaultResult = await get('sourceType=default');
        expect(defaultResult.status).toBe(200);
        expect(
          defaultResult.body.sessions.map(
            (session: { sessionId: string }) => session.sessionId,
          ),
        ).toEqual([defaultId, legacyId]);

        const organizedFirstPage = await get(
          'view=organized&group=all&sourceType=default&size=1',
        );
        expect(organizedFirstPage.status).toBe(200);
        expect(
          organizedFirstPage.body.sessions.map(
            (session: { sessionId: string }) => session.sessionId,
          ),
        ).toEqual([defaultId]);
        const organizedSecondPage = await get(
          `view=organized&group=all&sourceType=default&size=1&cursor=${encodeURIComponent(
            organizedFirstPage.body.nextCursor,
          )}`,
        );
        expect(organizedSecondPage.status).toBe(200);
        expect(
          organizedSecondPage.body.sessions.map(
            (session: { sessionId: string }) => session.sessionId,
          ),
        ).toEqual([legacyId]);
        const mismatchedCursor = await get(
          `view=organized&group=all&sourceType=scheduled_task&size=1&cursor=${encodeURIComponent(
            organizedFirstPage.body.nextCursor,
          )}`,
        );
        expect(mismatchedCursor.status).toBe(400);
        expect(mismatchedCursor.body.code).toBe('invalid_cursor');

        const sourceIdResult = await get('sourceType=default&sourceId=web-1');
        expect(sourceIdResult.status).toBe(200);
        expect(
          sourceIdResult.body.sessions.map(
            (session: { sessionId: string }) => session.sessionId,
          ),
        ).toEqual([defaultId]);

        const organizedSourceIdResult = await get(
          'view=organized&group=all&sourceType=default&sourceId=web-1',
        );
        expect(organizedSourceIdResult.status).toBe(200);
        expect(
          organizedSourceIdResult.body.sessions.map(
            (session: { sessionId: string }) => session.sessionId,
          ),
        ).toEqual([defaultId]);
      });

      it('returns persisted sessions matching sourceType and sourceId', async () => {
        await writeStoredSession({
          sessionId: '550e8400-e29b-41d4-a716-446655440101',
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:00:00.000Z',
          prompt: 'matching source',
          mtime: new Date('2026-05-17T12:00:00.000Z'),
          sourceType: 'scheduled_task',
          sourceId: 'task-123',
        });
        await writeStoredSession({
          sessionId: '550e8400-e29b-41d4-a716-446655440102',
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:01:00.000Z',
          prompt: 'different source',
          mtime: new Date('2026-05-17T12:01:00.000Z'),
          sourceType: 'scheduled_task',
          sourceId: 'task-456',
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge(), boundWorkspace: WS_BOUND },
        );

        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?sourceType=scheduled_task&sourceId=task-123`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.body.sessions).toEqual([
          expect.objectContaining({
            sessionId: '550e8400-e29b-41d4-a716-446655440101',
            sourceType: 'scheduled_task',
            sourceId: 'task-123',
          }),
        ]);
      });

      it('filters a restored legacy session by live source metadata', async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440301';
        await writeStoredSession({
          sessionId,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:00:00.000Z',
          prompt: 'legacy channel session',
          mtime: new Date('2026-05-17T12:00:00.000Z'),
        });
        const bridge = fakeBridge({
          listImpl: () => [
            {
              sessionId,
              workspaceCwd: WS_BOUND,
              createdAt: '2026-05-17T12:00:00.000Z',
              updatedAt: '2026-05-17T12:03:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
              sourceType: 'channel',
              sourceId: 'dingtalk-main',
            },
          ],
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge, boundWorkspace: WS_BOUND },
        );

        const filtered = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?sourceType=channel&sourceId=dingtalk-main`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(filtered.status).toBe(200);
        expect(filtered.body.sessions).toEqual([
          expect.objectContaining({
            sessionId,
            sourceType: 'channel',
            sourceId: 'dingtalk-main',
          }),
        ]);

        const organized = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?view=organized&group=all&sourceType=channel&sourceId=dingtalk-main`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(organized.status).toBe(200);
        expect(organized.body.sessions).toEqual([
          expect.objectContaining({
            sessionId,
            sourceType: 'channel',
            sourceId: 'dingtalk-main',
          }),
        ]);
      });

      it('rejects sourceId without sourceType', async () => {
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge(), boundWorkspace: WS_BOUND },
        );
        const res = await request(app)
          .get(
            `/workspace/${encodeURIComponent(WS_BOUND)}/sessions?sourceId=task-123`,
          )
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_session_source');
      });
    });
  });
});
