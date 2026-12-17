/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect } from 'vitest';
import { listWorkspaceSessionsForResponse } from './server.js';
import { invalidateWorkspaceSessionListCache } from './server/session-list.js';
import { Storage } from '@qwen-code/qwen-code-core';
import {
  useSessionRuntime,
  writeStoredSession,
} from './__tests__/server-session-fixture.js';

describe('createServeApp', () => {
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
